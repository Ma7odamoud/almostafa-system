/**
 * The sync conflicts screen (plan §3.4).
 *
 * Two kinds of items:
 * - A shop operation the cloud refused (e.g. a payment on an order cancelled at home). It waits in the
 *   shop with the operations that depend on it. The owner can try it again (after fixing the cause), or
 *   drop it: the shop's copy of what it changed is then taken back from the cloud.
 * - An operation the cloud applied but that needs a look (e.g. a shop sale that took a fabric below zero).
 *   The owner fixes it with the normal screens (stocktake, reversal) and marks it as reviewed.
 *
 * Nothing is ever deleted from the history: decisions are written on the items.
 */
import { REPLICATED_TABLES } from '../db/schema'
import { AppError, type Queryable } from '../db/sqlserver'
import type { Services } from '../services'
import { columns, dataColumns, portable, q as quote } from '../cloud/clouddb'
import { takeSyncLock } from './context'
import { restoreShopIdRange } from './idrange'
import { readQueue, type QueuedOp } from './ops'
import { recomputeBalances, upsertRows } from './pull'
import { ownedKeys, referencedKeys } from './push'

export const KIND_LABELS: Record<string, string> = {
  'settings.set': 'تعديل الإعدادات',
  'fabrics.create': 'إضافة قماش',
  'fabrics.update': 'تعديل قماش',
  'fabrics.remove': 'مسح قماش',
  'fabrics.archive': 'أرشفة قماش',
  'fabrics.website': 'إظهار قماش على الموقع',
  'fabrics.adjust': 'جرد قماش',
  'types.save': 'نوع قماش',
  'types.remove': 'مسح نوع قماش',
  'suppliers.save': 'مورد',
  'suppliers.archive': 'أرشفة مورد',
  'customers.save': 'عميل',
  'purchases.create': 'فاتورة شراء',
  'purchases.reverse': 'إلغاء فاتورة شراء',
  'sales.create': 'فاتورة بيع',
  'sales.reverse': 'إلغاء فاتورة بيع',
  'tailoring.save': 'طلب تفصيل',
  'tailoring.status': 'تغيير حالة طلب تفصيل',
  'tailoring.complete': 'إكمال وسداد طلب تفصيل',
  'tailoring.cancel': 'إلغاء طلب تفصيل',
  'tailoring.adjust': 'تسوية طلب تفصيل',
  'tailoring.payment': 'دفعة على طلب تفصيل',
  'expenses.create': 'مصروف',
  'expenses.reverse': 'إلغاء مصروف',
  'categories.save': 'بند مصروفات',
  'categories.archive': 'أرشفة بند مصروفات'
}

export interface ConflictItem {
  /** 'refused': waits in the shop for a decision. 'review': applied in the cloud, needs a look. */
  type: 'refused' | 'review'
  /** Queue sequence (refused) or cloud conflict id (review). */
  id: number
  opId: string
  kind: string
  label: string
  reason: string
  device: string
  recordedAt: string | null
  businessDate: string | null
  /** Shop operations waiting behind this one (refused only). */
  waiting: number
}

/** Refused operations, from the shop's own queue (works offline). */
export async function refusedInShop(shop: Services): Promise<ConflictItem[]> {
  const refused = await readQueue(shop, 'CONFLICT', 10_000)
  const pending = await readQueue(shop, 'PENDING', 10_000)
  const reasons = await shop.db.query<{ seq: number; last_error: string | null }>(`SELECT seq, last_error FROM dbo.sync_op_queue WHERE state = 'CONFLICT'`)
  const reasonOf = new Map(reasons.map((r) => [r.seq, r.last_error ?? '']))
  return refused.map((op) => ({
    type: 'refused' as const,
    id: op.seq,
    opId: op.opId,
    kind: op.kind,
    label: KIND_LABELS[op.kind] ?? op.kind,
    reason: reasonOf.get(op.seq) ?? '',
    device: op.device,
    recordedAt: op.recordedAt,
    businessDate: op.businessDate,
    waiting: dependentsOf([op], pending).length
  }))
}

/** Items to review (and, seen from the home computer, the shop's refused operations), from the cloud. */
export async function openInCloud(cloud: Queryable, includeRefused: boolean): Promise<ConflictItem[]> {
  const rows = await cloud.query<{ id: number; op_id: string; kind: string; reason: string; device: string; details: string | null; created_at: string }>(
    `SELECT id, CONVERT(VARCHAR(36), op_id) AS op_id, kind, reason, device, details, CONVERT(VARCHAR(19), created_at, 120) AS created_at
       FROM dbo.sync_conflicts WHERE resolved_at IS NULL ORDER BY id`
  )
  const out: ConflictItem[] = []
  for (const r of rows) {
    let d: { recordedAt?: string; businessDate?: string; applied?: boolean } = {}
    try {
      d = r.details ? JSON.parse(r.details) : {}
    } catch {
      /* keep defaults */
    }
    if (!d.applied && !includeRefused) continue
    out.push({
      type: d.applied ? 'review' : 'refused',
      id: r.id,
      opId: r.op_id.toLowerCase(),
      kind: r.kind,
      label: KIND_LABELS[r.kind] ?? r.kind,
      reason: r.reason,
      device: r.device,
      recordedAt: d.recordedAt ?? r.created_at,
      businessDate: d.businessDate ?? null,
      waiting: 0
    })
  }
  return out
}

/** Pending operations that build on the given ones (directly or through each other), in queue order. */
export function dependentsOf(roots: QueuedOp[], pending: QueuedOp[]): QueuedOp[] {
  const owned = new Set<string>()
  for (const r of roots) for (const k of ownedKeys(r)) owned.add(k)
  const out: QueuedOp[] = []
  for (const op of pending) {
    if (op.seq < Math.min(...roots.map((r) => r.seq))) continue
    if (referencedKeys(op).some((k) => owned.has(k))) {
      out.push(op)
      for (const k of ownedKeys(op)) owned.add(k)
    }
  }
  return out
}

async function closeInCloud(cloud: Queryable, opIds: string[], resolution: string, by: string): Promise<void> {
  for (const id of opIds)
    await cloud.exec(
      `UPDATE dbo.sync_conflicts SET resolution = @r, resolved_by = @b, resolved_at = SYSDATETIME() WHERE op_id = @id AND resolved_at IS NULL`,
      { id, r: resolution, b: by }
    )
}

async function refusedOp(shop: Services, seq: number): Promise<QueuedOp> {
  const op = (await readQueue(shop, 'CONFLICT', 10_000)).find((o) => o.seq === seq)
  if (!op) throw new AppError('التعارض ده اتحل قبل كده')
  return op
}

/** Try a refused operation again (the cause was fixed, e.g. the order was reopened at home). */
export async function retryRefused(shop: Services, cloud: Services, seq: number): Promise<void> {
  const op = await refusedOp(shop, seq)
  await shop.db.exec(`UPDATE dbo.sync_op_queue SET state = 'PENDING', last_error = NULL WHERE seq = @s AND state = 'CONFLICT'`, { s: seq })
  // the old item is closed; if it is refused again, a new one is listed
  await closeInCloud(cloud.db, [op.opId], 'RETRY', 'SHOP')
}

/**
 * Drop a refused operation and everything waiting behind it. The shop's copy of every row they created or
 * changed is replaced by the cloud's (or removed when the cloud does not have it), in one transaction.
 * Needs the cloud reachable.
 */
export async function dropRefused(shop: Services, cloud: Services, seq: number): Promise<{ dropped: number }> {
  const root = await refusedOp(shop, seq)
  const pending = await readQueue(shop, 'PENDING', 10_000)
  const ops = [root, ...dependentsOf([root], pending)]
  const keys = new Set<string>()
  for (const o of ops) for (const k of ownedKeys(o)) keys.add(k)

  // the cloud's version of each of these rows (network first, then one local transaction)
  const byTable = new Map<string, number[]>()
  for (const k of keys) {
    const [t, id] = k.split(':')
    if (!byTable.has(t)) byTable.set(t, [])
    byTable.get(t)!.push(Number(id))
  }
  const fromCloud: { table: string; cols: Awaited<ReturnType<typeof columns>>; rows: Record<string, unknown>[]; ids: number[] }[] = []
  for (const t of REPLICATED_TABLES) {
    const ids = byTable.get(t)
    if (!ids?.length || t === 'settings') continue
    const cloudCols = dataColumns(await columns(cloud.db, t))
    const localNames = new Set(dataColumns(await columns(shop.db, t)).map((c) => c.name))
    const cols = cloudCols.filter((c) => localNames.has(c.name))
    const list = ids.filter((n) => Number.isSafeInteger(n)).join(', ')
    const rows = await cloud.db.query(`SELECT ${cols.map(portable).join(', ')} FROM dbo.${quote(t)} WHERE id IN (${list})`)
    fromCloud.push({ table: t, cols, rows, ids })
  }

  await shop.db.tx(async (t) => {
    await takeSyncLock(t, 'Exclusive')
    for (const tb of REPLICATED_TABLES) {
      await t.exec(`ALTER TABLE dbo.${quote(tb)} NOCHECK CONSTRAINT ALL`)
      await t.exec(`DISABLE TRIGGER ALL ON dbo.${quote(tb)}`)
    }
    // children first: rows the cloud does not have are removed
    for (const c of [...fromCloud].reverse()) {
      const have = new Set(c.rows.map((r) => Number(r.id)))
      for (const id of c.ids) if (!have.has(id)) await t.exec(`DELETE FROM dbo.${quote(c.table)} WHERE id = @id`, { id })
    }
    const counter = { rows: 0, deleted: 0, kept: 0, waitingForQueue: false }
    for (const c of fromCloud) await upsertRows(t, { table: c.table, cols: c.cols, rows: c.rows }, new Set(), counter)
    await recomputeBalances(t)
    await restoreShopIdRange(t)
    for (const tb of REPLICATED_TABLES) {
      await t.exec(`ENABLE TRIGGER ALL ON dbo.${quote(tb)}`)
      await t.exec(`ALTER TABLE dbo.${quote(tb)} WITH CHECK CHECK CONSTRAINT ALL`)
    }
    for (const o of ops)
      await t.exec(
        `UPDATE dbo.sync_op_queue SET state = 'DROPPED', resolution = @r, resolved_at = SYSDATETIME() WHERE seq = @s`,
        { s: o.seq, r: o.seq === root.seq ? 'اتلغت بقرار صاحب المحل' : 'اتلغت مع العملية اللي كانت معتمدة عليها' }
      )
  })
  await closeInCloud(cloud.db, [root.opId], 'DROPPED', 'SHOP')
  return { dropped: ops.length }
}

/** An applied operation the owner has looked at (and fixed with the normal screens if needed). */
export async function markReviewed(cloud: Queryable, id: number, by: string): Promise<void> {
  const n = await cloud.exec(
    `UPDATE dbo.sync_conflicts SET resolution = 'REVIEWED', resolved_by = @b, resolved_at = SYSDATETIME() WHERE id = @id AND resolved_at IS NULL`,
    { id, b: by }
  )
  if (n === 0) throw new AppError('البند ده اتراجع قبل كده')
}
