/**
 * Sends the shop's operation queue to the cloud: oldest first, each operation applied once.
 *
 * - Applied (or already applied before): the operation is marked SENT.
 * - Refused by a business rule in the cloud (e.g. the fabric was sold meanwhile from home): it becomes a
 *   CONFLICT, recorded in the cloud's conflict list, and only the operations that depend on it wait.
 *   Everything else keeps going, so one conflict never stops the shop.
 * - No connection or any other technical error: it stops and tries again later, in the same order.
 */
import { SCHEMA_VERSION } from '../db/schema'
import { AppError, type Queryable } from '../db/sqlserver'
import type { Services } from '../services'
import { readQueue, replayOp, type QueuedOp } from './ops'

export interface PushResult {
  sent: number
  duplicates: number
  conflicts: number
  /** Operations applied with something for the owner to review (e.g. a balance below zero). */
  notices: number
  /** Operations kept back because an earlier operation they depend on is in conflict. */
  waiting: number
  /** Set when sending stopped early (no connection, version mismatch…). */
  stoppedReason: string | null
}

/** Rows an operation creates or changes, as "table:id" keys, to know which later operations depend on it. */
const PRIMARY_TABLE: Record<string, string> = {
  fabrics: 'fabrics',
  types: 'fabric_types',
  suppliers: 'suppliers',
  customers: 'customers',
  purchases: 'purchases',
  sales: 'sales',
  tailoring: 'tailoring_orders',
  expenses: 'expenses',
  categories: 'expense_categories'
}

function idOf(v: unknown): number | null {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? v : null
}

/** The rows an operation works on (its target and everything it points to). */
export function referencedKeys(op: Pick<QueuedOp, 'kind' | 'payload'>): string[] {
  const keys: string[] = []
  const table = PRIMARY_TABLE[op.kind.split('.')[0]]
  const p = op.payload as Record<string, unknown> | number | null
  if (typeof p === 'number') {
    if (table) keys.push(`${table}:${p}`)
    return keys
  }
  if (!p || typeof p !== 'object') return keys
  const id = idOf(p.id)
  if (table && id) keys.push(`${table}:${id}`)
  const fabricId = idOf(p.fabricId)
  if (fabricId) keys.push(`fabrics:${fabricId}`)
  for (const [k, t] of [
    ['supplierId', 'suppliers'],
    ['customerId', 'customers'],
    ['categoryId', 'expense_categories'],
    ['typeId', 'fabric_types']
  ] as const) {
    const v = idOf(p[k])
    if (v) keys.push(`${t}:${v}`)
  }
  if (Array.isArray(p.lines)) for (const l of p.lines as Record<string, unknown>[]) if (idOf(l?.fabricId)) keys.push(`fabrics:${l.fabricId}`)
  return keys
}

/** What a conflicting operation "owns": the rows it created and the row it changes. */
export function ownedKeys(op: QueuedOp): string[] {
  const keys = op.allocations.map(([t, id]) => `${t}:${id}`)
  const table = PRIMARY_TABLE[op.kind.split('.')[0]]
  const p = op.payload as Record<string, unknown> | number | null
  const id = typeof p === 'number' ? p : p && typeof p === 'object' ? idOf(p.id) : null
  if (table && id) keys.push(`${table}:${id}`)
  return keys
}

/** The cloud must run the same version of the database as this program, or operations could mean something else. */
export async function versionProblem(cloud: Queryable): Promise<string | null> {
  const r = await cloud.one<{ v: number | null }>(`SELECT MAX(version) AS v FROM dbo.schema_migrations`)
  const v = r?.v ?? 0
  if (v > SCHEMA_VERSION) return 'السحابة عليها نسخة أحدث من البرنامج اللي على الجهاز ده. حدّث البرنامج الأول، والعمليات هتفضل مستنية لحد ما تحدّث.'
  if (v < SCHEMA_VERSION) return 'السحابة عليها نسخة أقدم من البرنامج. افتح البرنامج تاني وهو متصل بالنت علشان يحدّثها.'
  return null
}

async function markSent(shop: Services, op: QueuedOp): Promise<void> {
  await shop.db.exec(
    `UPDATE dbo.sync_op_queue SET state = 'SENT', sent_at = SYSDATETIME(), attempts = attempts + 1, last_error = NULL WHERE seq = @s`,
    { s: op.seq }
  )
}

async function markConflict(shop: Services, cloud: Services, op: QueuedOp, reason: string): Promise<void> {
  // the cloud keeps the list that both computers see; the shop keeps the operation and its reason
  await cloud.db.exec(
    `IF NOT EXISTS (SELECT 1 FROM dbo.sync_conflicts WHERE op_id = @id AND resolved_at IS NULL)
       INSERT INTO dbo.sync_conflicts(op_id, device, kind, reason, details) VALUES (@id, @dev, @k, @r, @d)`,
    {
      id: op.opId,
      dev: op.device,
      k: op.kind,
      r: reason.slice(0, 1000),
      d: JSON.stringify({ payload: op.payload, businessDate: op.businessDate, recordedAt: op.recordedAt, seq: op.seq })
    }
  )
  await shop.db.exec(`UPDATE dbo.sync_op_queue SET state = 'CONFLICT', attempts = attempts + 1, last_error = @e WHERE seq = @s`, {
    e: reason.slice(0, 1000),
    s: op.seq
  })
}

/** An applied operation the owner should still look at: listed with the conflicts, nothing waits on it. */
async function addReviewItem(cloud: Services, op: QueuedOp, reason: string): Promise<void> {
  await cloud.db.exec(`INSERT INTO dbo.sync_conflicts(op_id, device, kind, reason, details, options) VALUES (@id, @dev, @k, @r, @d, @o)`, {
    id: op.opId,
    dev: op.device,
    k: op.kind,
    r: reason.slice(0, 1000),
    d: JSON.stringify({ payload: op.payload, businessDate: op.businessDate, recordedAt: op.recordedAt, seq: op.seq, applied: true }),
    o: JSON.stringify(['STOCKTAKE', 'REVERSE_SALE', 'ACCEPT'])
  })
}

async function markFailed(shop: Services, op: QueuedOp, reason: string): Promise<void> {
  await shop.db.exec(`UPDATE dbo.sync_op_queue SET attempts = attempts + 1, last_error = @e WHERE seq = @s`, { e: reason.slice(0, 1000), s: op.seq })
}

/** Shop computer's last contact, for the home computer's status line. */
export async function reportDevice(cloud: Queryable, device: string, appVersion: string | null): Promise<void> {
  await cloud.exec(
    `MERGE dbo.sync_devices AS d USING (SELECT @dev AS device) AS s ON d.device = s.device
     WHEN MATCHED THEN UPDATE SET last_seen_at = SYSDATETIME(), app_version = @av, schema_version = @sv
     WHEN NOT MATCHED THEN INSERT (device, role, app_version, schema_version, last_seen_at) VALUES (@dev, 'SHOP', @av, @sv, SYSDATETIME());`,
    { dev: device, av: appVersion, sv: SCHEMA_VERSION }
  )
}

/** A technical failure (connection, timeout…) as opposed to a business rule the cloud refused. */
function isTechnical(e: unknown): boolean {
  return !(e instanceof AppError)
}

export async function pushQueue(shop: Services, cloud: Services, opts: { appVersion?: string | null; batch?: number } = {}): Promise<PushResult> {
  const res: PushResult = { sent: 0, duplicates: 0, conflicts: 0, notices: 0, waiting: 0, stoppedReason: null }
  const problem = await versionProblem(cloud.db)
  if (problem) return { ...res, stoppedReason: problem }

  // what the operations already in conflict own: later operations touching it must wait for the decision
  const blocked = new Set<string>()
  for (const c of await readQueue(shop, 'CONFLICT', 10_000)) for (const k of ownedKeys(c)) blocked.add(k)

  const pending = await readQueue(shop, 'PENDING', opts.batch ?? 1000)
  for (const op of pending) {
    if (referencedKeys(op).some((k) => blocked.has(k))) {
      res.waiting++
      for (const k of ownedKeys(op)) blocked.add(k) // and whatever depends on this one waits too
      await shop.db.exec(`UPDATE dbo.sync_op_queue SET last_error = @e WHERE seq = @s`, {
        e: 'مستنية حل تعارض في عملية قبلها',
        s: op.seq
      })
      continue
    }
    try {
      const r = await replayOp(cloud, op)
      await markSent(shop, op)
      if (r.status === 'applied') {
        res.sent++
        for (const n of r.notices) {
          await addReviewItem(cloud, op, n)
          res.notices++
        }
      } else res.duplicates++
    } catch (e) {
      const msg = (e as Error).message ?? String(e)
      if (isTechnical(e)) {
        await markFailed(shop, op, msg).catch(() => undefined)
        res.stoppedReason = msg
        break
      }
      await markConflict(shop, cloud, op, msg)
      res.conflicts++
      for (const k of ownedKeys(op)) blocked.add(k)
    }
  }
  if (!res.stoppedReason) await reportDevice(cloud.db, 'SHOP', opts.appVersion ?? null).catch(() => undefined)
  return res
}
