/**
 * Operation context for the shop's offline-first sync (phase 2).
 *
 * Every change on the shop computer is one "operation": an IPC command (kind + its input) run by the normal
 * service code. While an operation runs inside `record`, every row it inserts gets its id and global uid
 * written down ("allocations"), and the operation itself is appended to `sync_op_queue` in the SAME
 * transaction as its effects: both are saved, or neither is.
 *
 * The cloud later runs the very same command (`replay`) with the same code. Each insert then takes the id and
 * uid that the shop gave it, so the shop and the cloud keep identical rows (and the daily comparison keeps
 * matching). The operation id is written to `sync_applied_ops` in the same cloud transaction, so an
 * operation that arrives twice is applied once.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { today } from '@shared/dates'
import { AppError, setTxObserverSource, type Params, type ParamValue, type Queryable, type TxObserver } from '../db/sqlserver'

/** One inserted row: table, identity id and global uid. */
export type Allocation = [table: string, id: number, uid: string]

export type OpMode = 'record' | 'replay'

export interface OpInfo {
  opId: string
  kind: string
  payload: unknown
  /** Business day the operation belongs to (inputs without an explicit date use it). */
  businessDate: string
  /**
   * When the operation really happened (shop's local time, 'YYYY-MM-DD HH:mm:ss'). Every timestamp the
   * operation writes uses it, so the cloud's copy shows the real time even when it arrives the next morning.
   */
  recordedAt: string
  /** Computer that recorded the operation. */
  device: string
  appVersion?: string
}

/** Raised on the cloud when an operation was already applied (it arrived twice). Nothing is changed. */
export class AlreadyAppliedError extends Error {
  constructor(readonly opId: string) {
    super('العملية اتنفذت قبل كده')
    this.name = 'AlreadyAppliedError'
  }
}

/** Raised when the cloud's run of an operation does not create the same rows as the shop's run. */
export class ReplayMismatchError extends AppError {
  constructor(detail: string) {
    super(`نتيجة العملية على السحابة مختلفة عن المحل: ${detail}`)
    this.name = 'ReplayMismatchError'
  }
}

export class OpContext implements TxObserver {
  readonly allocations: Allocation[] = []
  /** Things the owner must look at although the operation was applied (e.g. a balance went negative). */
  readonly notices: string[] = []
  private cursor = 0
  private txCount = 0

  constructor(
    readonly mode: OpMode,
    readonly info: OpInfo,
    /** Replay only: the ids and uids the shop allocated, in the order its code inserted them. */
    private readonly expected: Allocation[] = []
  ) {}

  /** Next id/uid for an insert into `table` during replay. */
  take(table: string): Allocation {
    const a = this.expected[this.cursor]
    if (!a) throw new ReplayMismatchError(`سجل زيادة في ${table}`)
    if (a[0] !== table) throw new ReplayMismatchError(`المتوقع سجل في ${a[0]} ولقينا ${table}`)
    this.cursor++
    return a
  }

  /** Clears recorded state when a transaction rolls back due to a deadlock and is retried. */
  reset(): void {
    this.allocations.length = 0
    this.notices.length = 0
    this.cursor = 0
    this.txCount = 0
  }

  async begin(q: Queryable): Promise<void> {
    this.txCount++
    // one operation = one transaction; anything else could save half an operation
    if (this.txCount > 1) throw new AppError('خطأ داخلي: العملية بتفتح أكتر من معاملة')
    // a recorded operation and a pull from the cloud never overlap (the pull takes this lock exclusively)
    if (this.mode === 'record') await takeSyncLock(q, 'Shared')
    if (this.mode === 'replay') {
      const done = await q.one('SELECT 1 AS x FROM dbo.sync_applied_ops WITH (UPDLOCK, HOLDLOCK) WHERE op_id = @id', { id: this.info.opId })
      if (done) throw new AlreadyAppliedError(this.info.opId)
    }
  }

  async beforeCommit(q: Queryable): Promise<void> {
    if (this.mode === 'record') {
      await q.exec(
        `INSERT INTO dbo.sync_op_queue(op_id, kind, payload, business_date, recorded_at, allocations, device, app_version)
         VALUES (@id, @k, @p, @d, @at, @a, @dev, @v)`,
        {
          id: this.info.opId,
          k: this.info.kind,
          p: JSON.stringify(this.info.payload ?? null),
          d: this.info.businessDate,
          at: this.info.recordedAt,
          a: JSON.stringify(this.allocations),
          dev: this.info.device,
          v: this.info.appVersion ?? null
        }
      )
    } else {
      if (this.cursor !== this.expected.length) {
        const left = this.expected.slice(this.cursor).map((a) => a[0])
        throw new ReplayMismatchError(`سجلات ما اتعملتش: ${[...new Set(left)].join('، ')}`)
      }
      await q.exec(`INSERT INTO dbo.sync_applied_ops(op_id, device, kind, result) VALUES (@id, @dev, @k, @r)`, {
        id: this.info.opId,
        dev: this.info.device,
        k: this.info.kind,
        r: JSON.stringify({ rows: this.expected.length })
      })
    }
  }
}

export const opStore = new AsyncLocalStorage<OpContext>()

/**
 * Lock inside the shop database between recording operations (shared) and applying cloud changes
 * (exclusive). It is released with the transaction. The app and the sync worker may both run.
 */
export async function takeSyncLock(q: Queryable, mode: 'Shared' | 'Exclusive', timeoutMs = 60_000): Promise<void> {
  const r = await q.one<{ rc: number }>(
    `DECLARE @rc INT; EXEC @rc = sp_getapplock @Resource = N'almostafa_sync', @LockMode = @m, @LockOwner = 'Transaction', @LockTimeout = @t; SELECT @rc AS rc;`,
    { m: mode, t: timeoutMs }
  )
  if (!r || r.rc < 0) throw new AppError('المزامنة مشغولة دلوقتي، جرب تاني بعد ثواني')
}

setTxObserverSource(() => opStore.getStore())

/**
 * A shop sale is a fact (the fabric left the shop). When it reaches the cloud after the same fabric was
 * sold elsewhere, it is recorded anyway and the balance may go below zero; the owner then reviews it.
 */
export function shortageAllowed(): boolean {
  const c = opStore.getStore()
  return c?.mode === 'replay' && c.info.kind === 'sales.create'
}

export function addNotice(text: string): void {
  opStore.getStore()?.notices.push(text)
}

/** Today, or the operation's own business day while an operation runs (so a replay next morning keeps the date). */
export function businessToday(): string {
  return opStore.getStore()?.info.businessDate ?? today()
}

/** Local time as 'YYYY-MM-DD HH:mm:ss'. */
export function localTimestamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

const TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/

/**
 * SQL expression for "now" inside UPDATE statements: the operation's own time while an operation runs,
 * otherwise the server clock. (The value is our own validated timestamp, never user text.)
 */
export function sqlNow(): string {
  const at = opStore.getStore()?.info.recordedAt
  return at && TIMESTAMP.test(at) ? `CAST('${at}' AS DATETIME2(0))` : 'SYSDATETIME()'
}

/** Creation-time column of each table (filled with the operation's time). */
const CREATED_COLUMN: Record<string, string> = {
  fabric_types: 'created_at',
  suppliers: 'created_at',
  customers: 'created_at',
  fabrics: 'created_at',
  stock_movements: 'created_at',
  purchases: 'created_at',
  sales: 'created_at',
  tailoring_orders: 'created_at',
  tailoring_entries: 'created_at',
  tailoring_payments: 'created_at',
  expenses: 'created_at',
  audit_log: 'at'
}
/** Tables that also have an updated_at column. */
const UPDATED_COLUMN = new Set(['fabrics', 'tailoring_orders'])

/** Run `fn` as a recorded shop operation. */
export function record<T>(info: Omit<OpInfo, 'opId' | 'recordedAt'> & { opId?: string; recordedAt?: string }, fn: () => Promise<T>): Promise<T> {
  const ctx = new OpContext('record', { ...info, opId: info.opId ?? randomUUID(), recordedAt: info.recordedAt ?? localTimestamp() })
  return opStore.run(ctx, fn)
}

/** Run `fn` as the cloud's replay of a shop operation, giving each insert the shop's id and uid. */
export function replay<T>(info: OpInfo, allocations: Allocation[], fn: () => Promise<T>, notices?: string[]): Promise<T> {
  const ctx = new OpContext('replay', info, allocations)
  return opStore.run(ctx, async () => {
    const r = await fn()
    notices?.push(...ctx.notices)
    return r
  })
}

const SAFE_NAME = /^[a-z_]+$/

/**
 * The single way business rows are inserted. Returns the new row's id.
 * - no operation running: identity id and a fresh uid;
 * - recording: same, and the id/uid are written down for the cloud;
 * - replaying: the shop's id and uid are inserted explicitly.
 */
export async function insertRow(q: Queryable, table: string, values: Record<string, ParamValue>): Promise<number> {
  if (!SAFE_NAME.test(table)) throw new AppError('اسم جدول غير صالح')
  const ctx = opStore.getStore()
  if (ctx) {
    // the operation's own time, identical on the shop and in the cloud
    values = { ...values }
    const created = CREATED_COLUMN[table]
    if (created && !(created in values)) values[created] = ctx.info.recordedAt
    if (UPDATED_COLUMN.has(table) && !('updated_at' in values)) values.updated_at = ctx.info.recordedAt
  }
  const cols = Object.keys(values)
  for (const c of cols) if (!SAFE_NAME.test(c)) throw new AppError('اسم عمود غير صالح')
  const params: Params = {}
  cols.forEach((c, i) => (params[`v${i}`] = values[c]))
  const list = cols.map((c) => `[${c}]`).join(', ')
  const vals = cols.map((_, i) => `@v${i}`).join(', ')

  if (ctx?.mode === 'replay') {
    const [, id, uid] = ctx.take(table)
    params.__id = id
    params.__uid = uid
    const r = await q.one<{ id: number }>(
      `SET IDENTITY_INSERT dbo.${table} ON;
       BEGIN TRY
         INSERT INTO dbo.${table}(id, uid, ${list}) OUTPUT inserted.id VALUES (@__id, @__uid, ${vals});
       END TRY
       BEGIN CATCH
         SET IDENTITY_INSERT dbo.${table} OFF;
         THROW;
       END CATCH
       SET IDENTITY_INSERT dbo.${table} OFF;`,
      params
    )
    return r!.id
  }

  const uid = randomUUID()
  params.__uid = uid
  const r = await q.one<{ id: number }>(`INSERT INTO dbo.${table}(uid, ${list}) OUTPUT inserted.id VALUES (@__uid, ${vals})`, params)
  const id = r!.id
  if (ctx?.mode === 'record') ctx.allocations.push([table, id, uid])
  return id
}
