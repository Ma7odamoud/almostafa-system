/**
 * Thin, typed access layer over Microsoft SQL Server (mssql + msnodesqlv8 / ODBC Driver 18).
 * - Named parameters: `@name` in SQL, values in a plain object.
 * - Numeric columns (BIGINT/INT/…) are returned as JS numbers (all values are safe integers).
 * - `tx()` runs a callback inside a single SQL transaction: everything commits or everything rolls back.
 */
import sql from 'mssql/msnodesqlv8'

export type ParamValue = string | number | boolean | null | undefined
export type Params = Record<string, ParamValue>

export interface DbConfig {
  server: string
  database: string
  driver?: string
  /** SQL Server login (cloud database). Without it the connection uses Windows authentication. */
  auth?: { user: string; password: string }
  /**
   * Hosted database (cloud): it already exists and has no access to `master`, so it is never created
   * here, and the connection is always encrypted.
   */
  hosted?: boolean
  /** Accept the server certificate without validating it (local SQL Server only). Defaults to true when not hosted. */
  trustServerCertificate?: boolean
}

export interface Queryable {
  query<T = Record<string, unknown>>(text: string, params?: Params): Promise<T[]>
  one<T = Record<string, unknown>>(text: string, params?: Params): Promise<T | undefined>
  multi(text: string, params?: Params): Promise<Record<string, unknown>[][]>
  exec(text: string, params?: Params): Promise<number>
}

/**
 * Hooks into a transaction (used by the sync to save an operation together with its effects).
 * `begin` runs right after BEGIN TRANSACTION, `beforeCommit` right before COMMIT, both on the same transaction.
 */
export interface TxObserver {
  begin(q: Queryable): Promise<void>
  beforeCommit(q: Queryable): Promise<void>
  /** Called before retrying a transaction that rolled back due to a transient deadlock. */
  reset?(): void
}

let observerSource: () => TxObserver | undefined = () => undefined

/** Set once by the sync module: returns the observer of the operation currently running, if any. */
export function setTxObserverSource(fn: () => TxObserver | undefined): void {
  observerSource = fn
}

/** Error raised for business-rule violations; message is shown to the user as-is (Arabic). */
export class AppError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AppError'
  }
}

const NUMERIC_TYPES = new Set(['BigInt', 'Int', 'SmallInt', 'TinyInt', 'Decimal', 'Numeric', 'Money', 'SmallMoney', 'Float', 'Real'])

function bind(req: sql.Request, params?: Params): void {
  if (!params) return
  for (const [k, v] of Object.entries(params)) {
    if (v === null || v === undefined) req.input(k, sql.NVarChar(sql.MAX), null)
    else if (typeof v === 'number') {
      if (!Number.isSafeInteger(v)) throw new AppError(`قيمة رقمية غير صالحة للحقل ${k}`)
      req.input(k, sql.BigInt, v)
    } else if (typeof v === 'boolean') req.input(k, sql.Bit, v)
    else req.input(k, sql.NVarChar(sql.MAX), v)
  }
}

function normalize(rs: sql.IRecordSet<Record<string, unknown>>): Record<string, unknown>[] {
  const cols = rs.columns as unknown as Record<string, { type?: { declaration?: string; name?: string } }>
  const numeric: string[] = []
  for (const [name, meta] of Object.entries(cols ?? {})) {
    const t = meta?.type as unknown as { name?: string } | undefined
    const tn = t?.name ?? (meta?.type as unknown as { declaration?: string })?.declaration ?? ''
    if (NUMERIC_TYPES.has(tn) || /int|decimal|numeric|money|float|real/i.test(tn)) numeric.push(name)
  }
  if (numeric.length === 0) return [...rs]
  return rs.map((row) => {
    const out = { ...row }
    for (const c of numeric) {
      const v = out[c]
      if (typeof v === 'string') out[c] = Number(v)
      else if (typeof v === 'bigint') out[c] = Number(v)
    }
    return out
  })
}

/** True when SQL Server aborted the request/transaction as a deadlock victim (error 1205). */
export function isDeadlockError(e: unknown): boolean {
  if (!e || e instanceof AppError) return false
  const err = e as { number?: number; message?: string; originalError?: { number?: number; info?: { number?: number; message?: string } } }
  const num = err.number ?? err.originalError?.number ?? err.originalError?.info?.number
  if (num === 1205) return true
  const msg = err.message ?? err.originalError?.info?.message ?? ''
  return /deadlock|was deadlocked/i.test(msg)
}

/** Retries transient SQL Server deadlocks (1205) with short exponential backoff + jitter. */
export async function withDeadlockRetry<T>(fn: () => Promise<T>, maxRetries = 3, baseDelayMs = 80): Promise<T> {
  let attempt = 0
  while (true) {
    try {
      return await fn()
    } catch (e) {
      if (!isDeadlockError(e) || attempt >= maxRetries) throw e
      attempt++
      if (baseDelayMs > 0) {
        const delay = baseDelayMs * 2 ** (attempt - 1) + Math.floor(Math.random() * 40)
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
    }
  }
}

/** Translate SQL Server errors into friendly Arabic messages. */
export function translateSqlError(e: unknown): Error {
  if (e instanceof AppError) return e
  if (isDeadlockError(e)) return new AppError('قاعدة البيانات مشغولة بعملية أخرى الآن — أعد المحاولة')
  const err = e as { number?: number; message?: string; originalError?: { info?: { number?: number; message?: string } } }
  const num = err.number ?? err.originalError?.info?.number
  const msg = err.message ?? String(e)
  if (num !== undefined && num >= 50000) return new AppError(msg.replace(/^.*\]\s*/, ''))
  if (num === 2627 || num === 2601 || /duplicate key|UNIQUE KEY/i.test(msg)) {
    if (/sku/i.test(msg)) return new AppError('كود الصنف مستخدم بالفعل لصنف آخر')
    if (/name/i.test(msg)) return new AppError('الاسم مستخدم بالفعل')
    if (/reversal/i.test(msg)) return new AppError('تم إلغاء هذه العملية من قبل')
    if (/recognition/i.test(msg)) return new AppError('تم احتساب ربح هذا الطلب من قبل')
    return new AppError('القيمة مكررة ومسجلة من قبل')
  }
  if (num === 547 || /CHECK constraint|FOREIGN KEY|REFERENCE constraint/i.test(msg)) {
    if (/REFERENCE|FOREIGN/i.test(msg)) return new AppError('لا يمكن تنفيذ العملية لأن هذا السجل مرتبط بعمليات أخرى')
    if (/fabrics_stock/i.test(msg)) return new AppError('الكمية غير متاحة في المخزون')
    return new AppError('البيانات المدخلة غير صالحة (قيمة سالبة أو صفر أو غير متسقة)')
  }
  if (/50\d{3}/.test(String(num))) return new AppError(msg)
  return e instanceof Error ? e : new Error(msg)
}

class Runner implements Queryable {
  constructor(
    protected target: () => sql.ConnectionPool | sql.Transaction,
    private readonly retryDeadlock = true
  ) {}

  protected request(): sql.Request {
    return new sql.Request(this.target() as sql.ConnectionPool)
  }

  private async runStatement<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return this.retryDeadlock ? await withDeadlockRetry(fn) : await fn()
    } catch (e) {
      throw this.retryDeadlock ? translateSqlError(e) : e
    }
  }

  async query<T = Record<string, unknown>>(text: string, params?: Params): Promise<T[]> {
    return this.runStatement(async () => {
      const req = this.request()
      bind(req, params)
      const r = await req.query(text)
      return (r.recordset ? normalize(r.recordset) : []) as T[]
    })
  }

  async one<T = Record<string, unknown>>(text: string, params?: Params): Promise<T | undefined> {
    const rows = await this.query<T>(text, params)
    return rows[0]
  }

  async multi(text: string, params?: Params): Promise<Record<string, unknown>[][]> {
    return this.runStatement(async () => {
      const req = this.request()
      bind(req, params)
      const r = await req.query(text)
      const sets = (r.recordsets ?? []) as unknown as sql.IRecordSet<Record<string, unknown>>[]
      return sets.map(normalize)
    })
  }

  async exec(text: string, params?: Params): Promise<number> {
    return this.runStatement(async () => {
      const req = this.request()
      bind(req, params)
      const r = await req.query(text)
      return r.rowsAffected.reduce((a, b) => a + b, 0)
    })
  }
}

/** ODBC value quoting: wrap in braces and double any closing brace (passwords may contain ; or }). */
function odbcValue(v: string): string {
  return `{${v.replace(/}/g, '}}')}}`
}

export function connectionString(cfg: DbConfig, database?: string): string {
  const driver = cfg.driver ?? 'ODBC Driver 18 for SQL Server'
  const trust = cfg.trustServerCertificate ?? !cfg.hosted
  const auth = cfg.auth ? `Uid=${odbcValue(cfg.auth.user)};Pwd=${odbcValue(cfg.auth.password)};` : 'Trusted_Connection=yes;'
  const enc = cfg.hosted ? 'Encrypt=yes;' : ''
  return `Driver={${driver}};Server=${cfg.server};Database=${database ?? cfg.database};${auth}${enc}TrustServerCertificate=${trust ? 'yes' : 'no'};`
}

/** Never let a password reach a message, a log or the screen. */
function redact(msg: string, cfg: DbConfig): string {
  const pw = cfg.auth?.password
  return pw ? msg.split(pw).join('***') : msg
}

async function openPool(cfg: DbConfig, database?: string, timeoutMs = 10000, requestTimeoutMs?: number): Promise<sql.ConnectionPool> {
  const pool = new sql.ConnectionPool({
    connectionString: connectionString(cfg, database),
    connectionTimeout: timeoutMs,
    requestTimeout: requestTimeoutMs ?? (cfg.hosted ? 45_000 : 30_000),
    pool: { min: 0, max: cfg.hosted ? 5 : 10, idleTimeoutMillis: 60000 },
    options: { useUTC: false }
  } as unknown as sql.config)
  try {
    await pool.connect()
  } catch (e) {
    const msg = redact((e as Error).message, cfg)
    throw new AppError(`تعذر الاتصال بخادم SQL Server (${cfg.server}): ${msg}`)
  }
  return pool
}

/** Run a statement against `master` (create / backup / restore database). */
export async function withMaster<T>(cfg: DbConfig, fn: (q: Queryable) => Promise<T>, timeoutMs = 10000): Promise<T> {
  const pool = await openPool(cfg, 'master', timeoutMs, 300_000)
  try {
    return await fn(new Runner(() => pool))
  } finally {
    await pool.close()
  }
}

export class Database extends Runner {
  private pool!: sql.ConnectionPool
  /** Serializes write transactions inside this process (single-user desktop app). */
  private chain: Promise<unknown> = Promise.resolve()

  private constructor(readonly config: DbConfig) {
    super(() => this.pool)
  }

  /**
   * Connects, creating the database if it does not exist yet (local SQL Server).
   * A hosted (cloud) database is never created here: it is made in the hosting control panel.
   */
  static async open(cfg: DbConfig): Promise<Database> {
    if (!/^[A-Za-z0-9_]+$/.test(cfg.database)) throw new AppError('اسم قاعدة البيانات غير صالح')
    if (cfg.hosted) {
      const db = new Database(cfg)
      db.pool = await openPool(cfg)
      await db.enableSnapshotReads()
      return db
    }
    // Fast path: the database already exists on 99.9% of startups — connect directly without a separate master pool
    const fast = new Database(cfg)
    try {
      fast.pool = await openPool(cfg)
      await fast.enableSnapshotReads()
      return fast
    } catch {
      await fast.pool?.close().catch(() => undefined)
      // Fall back to master to create the database on first run
    }
    await withMaster(cfg, async (m) => {
      await m.exec(
        `IF DB_ID(@db) IS NULL
         BEGIN
           EXEC('CREATE DATABASE [' + @db + ']');
           EXEC('ALTER DATABASE [' + @db + '] SET RECOVERY SIMPLE');
         END`,
        { db: cfg.database }
      )
      await m.exec(
        `IF (SELECT is_read_committed_snapshot_on FROM sys.databases WHERE name = @db) = 0
           EXEC('ALTER DATABASE [' + @db + '] SET READ_COMMITTED_SNAPSHOT ON WITH ROLLBACK IMMEDIATE')`,
        { db: cfg.database }
      )
    })
    const db = new Database(cfg)
    db.pool = await openPool(cfg)
    return db
  }

  /**
   * Reads must not wait for writers (the app relies on READ_COMMITTED_SNAPSHOT). On a hosted database
   * we may not be allowed to change it; that is reported by the cloud check instead of failing here.
   */
  async enableSnapshotReads(): Promise<boolean> {
    const r = await this.one<{ on: boolean }>('SELECT is_read_committed_snapshot_on AS [on] FROM sys.databases WHERE database_id = DB_ID()')
    if (r?.on) return true
    try {
      await this.exec('ALTER DATABASE CURRENT SET READ_COMMITTED_SNAPSHOT ON WITH ROLLBACK IMMEDIATE')
      return true
    } catch {
      return false
    }
  }

  async close(): Promise<void> {
    await this.chain.catch(() => undefined)
    if (this.pool?.connected) await this.pool.close()
  }

  async reopen(): Promise<void> {
    if (this.pool?.connected) await this.pool.close()
    this.pool = await openPool(this.config)
  }

  /** Execute `fn` atomically. Any thrown error rolls back every statement made through `q`. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
    const observer = observerSource()
    const run = async (): Promise<T> => {
      try {
        return await withDeadlockRetry(async () => {
          const t = new sql.Transaction(this.pool)
          await t.begin(sql.ISOLATION_LEVEL.READ_COMMITTED)
          let done = false
          t.on('rollback', () => (done = true))
          try {
            const q = new Runner(() => t, false)
            if (observer) await observer.begin(q)
            const result = await fn(q)
            if (observer) await observer.beforeCommit(q)
            await t.commit()
            done = true
            return result
          } catch (e) {
            if (!done) {
              try {
                await t.rollback()
              } catch {
                /* already rolled back by SQL Server (XACT_ABORT) */
              }
            }
            if (isDeadlockError(e)) observer?.reset?.()
            throw e
          }
        })
      } catch (e) {
        throw translateSqlError(e)
      }
    }
    const p = this.chain.then(run, run)
    this.chain = p.catch(() => undefined)
    return p
  }
}
