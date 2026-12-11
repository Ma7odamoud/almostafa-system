/**
 * Brings the cloud's changes into the shop's copy (website orders later, edits from the home computer,
 * and the cloud's own results of the shop's operations).
 *
 * - Asks the cloud "what changed since the last version I saw?" (row versions) and which rows were deleted.
 * - Runs only when nothing is waiting in the queue: the shop's own changes go first, so a row coming from
 *   the cloud can never undo a change the cloud has not received yet.
 * - Rows that belong to an operation in conflict stay as the shop has them until the conflict is decided.
 * - Writes everything in ONE local transaction, with the protection triggers switched off inside it
 *   (nobody else can write meanwhile), then checks every relation again before saving.
 * - Fabric balances are then recomputed from the stock ledger and the open reservations, so they always
 *   equal "cloud movements + the shop's own movements not accepted yet".
 */
import { columns, dataColumns, portable, q as quote, type ColumnInfo } from '../cloud/clouddb'
import { REPLICATED_TABLES } from '../db/schema'
import { AppError, type Params, type Queryable } from '../db/sqlserver'
import type { Services } from '../services'
import { takeSyncLock } from './context'
import { restoreShopIdRange } from './idrange'
import { readQueue } from './ops'
import { ownedKeys } from './push'

export const PULL_KEY = 'pull_rv'

export interface PullResult {
  /** Rows written into the shop's copy (new or changed). */
  rows: number
  deleted: number
  /** Rows kept as the shop has them because an operation on them is in conflict. */
  kept: number
  /** Nothing was pulled because the shop still has operations to send first. */
  waitingForQueue: boolean
}

const ZERO: PullResult = { rows: 0, deleted: 0, kept: 0, waitingForQueue: false }

/** The cloud's current row-version mark: every committed change is below it. */
export async function cloudMark(cloud: Queryable): Promise<string> {
  const r = await cloud.one<{ v: string }>(`SELECT CONVERT(VARCHAR(18), MIN_ACTIVE_ROWVERSION(), 1) AS v`)
  return r!.v
}

export async function getPullMark(shop: Queryable): Promise<string | null> {
  const r = await shop.one<{ v: string | null }>(`SELECT v FROM dbo.sync_state WHERE k = @k`, { k: PULL_KEY })
  return r?.v ?? null
}

export async function setPullMark(shop: Queryable, mark: string): Promise<void> {
  if (!/^0x[0-9A-Fa-f]{1,16}$/.test(mark)) throw new AppError('علامة مزامنة غير صالحة')
  await shop.exec(
    `MERGE dbo.sync_state AS t USING (SELECT @k AS k) AS s ON t.k = s.k
     WHEN MATCHED THEN UPDATE SET v = @v, updated_at = SYSDATETIME()
     WHEN NOT MATCHED THEN INSERT (k, v) VALUES (@k, @v);`,
    { k: PULL_KEY, v: mark }
  )
}

async function pendingCount(shop: Queryable): Promise<number> {
  const r = await shop.one<{ n: number }>(`SELECT COUNT(*) AS n FROM dbo.sync_op_queue WHERE state = 'PENDING'`)
  return r?.n ?? 0
}

export interface TableChanges {
  table: string
  cols: ColumnInfo[]
  rows: Record<string, unknown>[]
}

export async function pullChanges(shop: Services, cloud: Services): Promise<PullResult> {
  if ((await pendingCount(shop.db)) > 0) return { ...ZERO, waitingForQueue: true }
  const from = await getPullMark(shop.db)
  if (!from) throw new AppError('المزامنة لسه ما بدأتش على الجهاز ده')
  const to = await cloudMark(cloud.db)
  const range = { a: from, b: to }
  const RANGE = `row_ver >= CONVERT(BINARY(8), @a, 1) AND row_ver < CONVERT(BINARY(8), @b, 1)`

  // 1) read the changes from the cloud (network), before touching the shop's copy
  const changes: TableChanges[] = []
  for (const t of REPLICATED_TABLES) {
    const cloudCols = dataColumns(await columns(cloud.db, t))
    const localNames = new Set(dataColumns(await columns(shop.db, t)).map((c) => c.name))
    const cols = cloudCols.filter((c) => localNames.has(c.name))
    const rows = await cloud.db.query(`SELECT ${cols.map(portable).join(', ')} FROM dbo.${quote(t)} WHERE ${RANGE}`, range)
    changes.push({ table: t, cols, rows })
  }
  const deletes = await cloud.db.query<{ tbl: string; row_id: number }>(
    `SELECT tbl, row_id FROM dbo.sync_deletes WHERE ${RANGE} ORDER BY seq`,
    range
  )
  const total = changes.reduce((n, c) => n + c.rows.length, 0) + deletes.length

  // rows owned by operations in conflict keep the shop's version until the owner decides
  const keep = new Set<string>()
  for (const c of await readQueue(shop, 'CONFLICT', 10_000)) for (const k of ownedKeys(c)) keep.add(k)

  // 2) apply them in one local transaction
  const result = { ...ZERO }
  const applied = await shop.db.tx(async (t) => {
    // wait for any operation being recorded right now, and hold new ones until this is saved
    await takeSyncLock(t, 'Exclusive')
    // a change recorded while we were reading must reach the cloud first
    if ((await pendingCount(t)) > 0) return false
    if (total > 0) {
      // never stall UI reads behind an unbounded Sch-M wait during pull
      await t.exec('SET LOCK_TIMEOUT 15000')
      try {
        for (const tb of REPLICATED_TABLES) {
          await t.exec(`ALTER TABLE dbo.${quote(tb)} NOCHECK CONSTRAINT ALL`)
          await t.exec(`DISABLE TRIGGER ALL ON dbo.${quote(tb)}`)
        }
        const known = new Set<string>(REPLICATED_TABLES)
        for (const d of deletes) {
          if (!known.has(d.tbl)) continue
          if (keep.has(`${d.tbl}:${d.row_id}`)) {
            result.kept++
            continue
          }
          result.deleted += await t.exec(`DELETE FROM dbo.${quote(d.tbl)} WHERE id = @id`, { id: d.row_id })
        }
        for (const c of changes) await upsertRows(t, c, keep, result)
        await recomputeBalances(t)
        await restoreShopIdRange(t)
        for (const tb of REPLICATED_TABLES) {
          await t.exec(`ENABLE TRIGGER ALL ON dbo.${quote(tb)}`)
          // every relation is checked again: a broken change fails here and nothing is kept
          await t.exec(`ALTER TABLE dbo.${quote(tb)} WITH CHECK CHECK CONSTRAINT ALL`)
        }
      } finally {
        await t.exec('SET LOCK_TIMEOUT -1').catch(() => undefined)
      }
    }
    await setPullMark(t, to)
    return true
  })
  if (!applied) return { ...ZERO, waitingForQueue: true }
  return result
}

export async function upsertRows(t: Queryable, c: TableChanges, keep: Set<string>, result: PullResult): Promise<void> {
  if (c.rows.length === 0) return
  const natural = c.table === 'settings'
  const key = natural ? 'k' : 'id'
  const setCols = c.cols.filter((col) => col.name !== key)
  const identity = c.cols.some((col) => col.identity)
  if (identity) await t.exec(`SET IDENTITY_INSERT dbo.${quote(c.table)} ON`)
  try {
    for (const row of c.rows) {
      if (!natural && keep.has(`${c.table}:${row.id}`)) {
        result.kept++
        continue
      }
      const params: Params = {}
      c.cols.forEach((col, i) => (params[`c${i}`] = row[col.name] as Params[string]))
      const idx = (name: string) => c.cols.findIndex((col) => col.name === name)
      const set = setCols.map((col) => `${quote(col.name)} = @c${idx(col.name)}`).join(', ')
      const n = set ? await t.exec(`UPDATE dbo.${quote(c.table)} SET ${set} WHERE ${quote(key)} = @c${idx(key)}`, params) : 0
      if (n === 0) {
        await t.exec(
          `IF NOT EXISTS (SELECT 1 FROM dbo.${quote(c.table)} WHERE ${quote(key)} = @c${idx(key)})
             INSERT INTO dbo.${quote(c.table)} (${c.cols.map((col) => quote(col.name)).join(', ')}) VALUES (${c.cols.map((_, i) => `@c${i}`).join(', ')})`,
          params
        )
      }
      result.rows++
    }
  } finally {
    // never leave it on for the next table (the error, if any, is the one that matters)
    if (identity) await t.exec(`SET IDENTITY_INSERT dbo.${quote(c.table)} OFF`).catch(() => undefined)
  }
}

/** Balances = the stock ledger; reserved = open tailoring reservations. */
export async function recomputeBalances(t: Queryable): Promise<void> {
  await t.exec(
    `UPDATE f SET stock_qty = ISNULL(m.q, 0), stock_value = ISNULL(m.v, 0), reserved_qty = ISNULL(r.q, 0)
       FROM dbo.fabrics f
       LEFT JOIN (SELECT fabric_id, SUM(qty_delta) AS q, SUM(value_delta) AS v FROM dbo.stock_movements GROUP BY fabric_id) m ON m.fabric_id = f.id
       LEFT JOIN (SELECT fabric_id, SUM(qty) AS q FROM dbo.tailoring_fabric_lines WHERE state = 'RESERVED' GROUP BY fabric_id) r ON r.fabric_id = f.id
      WHERE f.stock_qty <> ISNULL(m.q, 0) OR f.stock_value <> ISNULL(m.v, 0) OR f.reserved_qty <> ISNULL(r.q, 0)`
  )
}
