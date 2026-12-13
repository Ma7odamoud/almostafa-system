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

function sameVal(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (a == null && b == null) return true
  if (a == null || b == null) return false
  return String(a) === String(b)
}

function sameRow(a: Record<string, unknown>, b: Record<string, unknown>, cols: ColumnInfo[]): boolean {
  for (const col of cols) {
    if (!sameVal(a[col.name], b[col.name])) return false
  }
  return true
}

/** Keeps only cloud rows that actually differ from the shop's local copy, avoiding redundant Sch-M locks on echoed pushes. */
async function filterActualChanges(
  shop: Queryable,
  changes: TableChanges[],
  deletes: { tbl: string; row_id: number }[],
  keep: Set<string>
): Promise<{ changes: TableChanges[]; deletes: { tbl: string; row_id: number }[]; kept: number }> {
  let kept = 0
  const outChanges: TableChanges[] = []
  for (const c of changes) {
    if (c.rows.length === 0) {
      outChanges.push(c)
      continue
    }
    const natural = c.table === 'settings'
    const key = natural ? 'k' : 'id'
    const candidates = c.rows.filter((r) => {
      if (!natural && keep.has(`${c.table}:${r.id}`)) {
        kept++
        return false
      }
      return true
    })
    if (candidates.length === 0) {
      outChanges.push({ ...c, rows: [] })
      continue
    }
    const localMap = new Map<string, Record<string, unknown>>()
    const BATCH = 200
    for (let i = 0; i < candidates.length; i += BATCH) {
      const slice = candidates.slice(i, i + BATCH)
      const params: Params = {}
      const ph = slice.map((r, j) => {
        params[`k${j}`] = r[key] as Params[string]
        return `@k${j}`
      })
      const existing = await shop.query<Record<string, unknown>>(
        `SELECT ${c.cols.map(portable).join(', ')} FROM dbo.${quote(c.table)} WHERE ${quote(key)} IN (${ph.join(', ')})`,
        params
      )
      for (const row of existing) localMap.set(String(row[key]), row)
    }
    const diffRows = candidates.filter((r) => {
      const local = localMap.get(String(r[key]))
      return !local || !sameRow(local, r, c.cols)
    })
    outChanges.push({ ...c, rows: diffRows })
  }

  const known = new Set<string>(REPLICATED_TABLES)
  const outDeletes: { tbl: string; row_id: number }[] = []
  const byTbl = new Map<string, number[]>()
  for (const d of deletes) {
    if (!known.has(d.tbl)) continue
    if (keep.has(`${d.tbl}:${d.row_id}`)) {
      kept++
      continue
    }
    const arr = byTbl.get(d.tbl) ?? []
    arr.push(d.row_id)
    byTbl.set(d.tbl, arr)
  }
  for (const [tbl, ids] of byTbl.entries()) {
    const uniq = [...new Set(ids)]
    for (let i = 0; i < uniq.length; i += 200) {
      const slice = uniq.slice(i, i + 200)
      const params: Params = {}
      const ph = slice.map((id, j) => {
        params[`id${j}`] = id
        return `@id${j}`
      })
      const present = await shop.query<{ id: number }>(`SELECT id FROM dbo.${quote(tbl)} WHERE id IN (${ph.join(', ')})`, params)
      for (const row of present) outDeletes.push({ tbl, row_id: row.id })
    }
  }
  return { changes: outChanges, deletes: outDeletes, kept }
}

export async function pullChanges(shop: Services, cloud: Services): Promise<PullResult> {
  if ((await pendingCount(shop.db)) > 0) return { ...ZERO, waitingForQueue: true }
  const from = await getPullMark(shop.db)
  if (!from) throw new AppError('المزامنة لسه ما بدأتش على الجهاز ده')
  const to = await cloudMark(cloud.db)
  const range = { a: from, b: to }
  const RANGE = `row_ver >= CONVERT(BINARY(8), @a, 1) AND row_ver < CONVERT(BINARY(8), @b, 1)`

  // 1) read the changes from the cloud (network), before touching the shop's copy
  const rawChanges: TableChanges[] = []
  for (const t of REPLICATED_TABLES) {
    const cloudCols = dataColumns(await columns(cloud.db, t))
    const localNames = new Set(dataColumns(await columns(shop.db, t)).map((c) => c.name))
    const cols = cloudCols.filter((c) => localNames.has(c.name))
    const rows = await cloud.db.query(`SELECT ${cols.map(portable).join(', ')} FROM dbo.${quote(t)} WHERE ${RANGE}`, range)
    rawChanges.push({ table: t, cols, rows })
  }
  const rawDeletes = await cloud.db.query<{ tbl: string; row_id: number }>(
    `SELECT tbl, row_id FROM dbo.sync_deletes WHERE ${RANGE} ORDER BY seq`,
    range
  )

  // rows owned by operations in conflict keep the shop's version until the owner decides
  const keep = new Set<string>()
  for (const c of await readQueue(shop, 'CONFLICT', 10_000)) for (const k of ownedKeys(c)) keep.add(k)

  // skip rows that are already identical locally (most pulls only echo the shop's own pushed ops)
  const filtered = await filterActualChanges(shop.db, rawChanges, rawDeletes, keep)
  const changes = filtered.changes
  const deletes = filtered.deletes
  const total = changes.reduce((n, c) => n + c.rows.length, 0) + deletes.length

  // 2) apply only real changes in one local transaction
  const result = { ...ZERO, kept: filtered.kept }
  const applied = await shop.db.tx(async (t) => {
    // wait for any operation being recorded right now, and hold new ones until this is saved
    await takeSyncLock(t, 'Exclusive')
    // a change recorded while we were reading must reach the cloud first
    if ((await pendingCount(t)) > 0) return false
    if (total > 0) {
      const touched = new Set<string>()
      for (const c of changes) if (c.rows.length > 0) touched.add(c.table)
      for (const d of deletes) touched.add(d.tbl)
      const needsRecompute = touched.has('stock_movements') || touched.has('tailoring_fabric_lines') || touched.has('fabrics')
      if (needsRecompute) touched.add('fabrics')
      // Only take Sch-M on all tables if there are deletes (incoming FKs); otherwise lock only touched tables in fixed order
      const lockTables = deletes.length > 0 ? [...REPLICATED_TABLES] : REPLICATED_TABLES.filter((tb) => touched.has(tb))

      // never stall UI reads behind an unbounded Sch-M wait during pull
      await t.exec('SET LOCK_TIMEOUT 15000')
      try {
        for (const tb of lockTables) {
          await t.exec(`ALTER TABLE dbo.${quote(tb)} NOCHECK CONSTRAINT ALL`)
          await t.exec(`DISABLE TRIGGER ALL ON dbo.${quote(tb)}`)
        }
        const known = new Set<string>(REPLICATED_TABLES)
        for (const d of deletes) {
          if (!known.has(d.tbl)) continue
          result.deleted += await t.exec(`DELETE FROM dbo.${quote(d.tbl)} WHERE id = @id`, { id: d.row_id })
        }
        for (const c of changes) await upsertRows(t, c, keep, result)
        if (needsRecompute) await recomputeBalances(t)
        await restoreShopIdRange(t)
        for (const tb of lockTables) {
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
