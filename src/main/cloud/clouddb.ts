/**
 * The cloud database (hosted SQL Server): compatibility check, full upload from the shop copy, and comparison.
 *
 * During the trial period the shop computer is the real source of data and the cloud is a copy of it.
 * "Upload" replaces every business table in the cloud with the shop's rows (same ids, so the same invoice
 * numbers), in ONE transaction: if the internet drops half way, the cloud stays exactly as it was.
 */
import { ensureCloudIdRange, restoreShopIdRange } from '../sync/idrange'
import { AppError, Database, type DbConfig, type Queryable } from '../db/sqlserver'
import { CLOUD_ID_BASE, REPLICATED_TABLES, SCHEMA_VERSION, migrate } from '../db/schema'

export const UPLOAD_CONFIRM_WORD = 'تأكيد'

/** Databases that must never be pushed to the cloud (demo / test copies). */
export function isNonProductionDatabase(name: string): boolean {
  return /demo|test|تجرب/i.test(name)
}

export interface CloudCheckItem {
  key: string
  label: string
  ok: boolean
  /** true = the plan cannot work without it */
  required: boolean
  detail: string
}

export interface CloudCheckReport {
  ok: boolean
  checkedAt: string
  items: CloudCheckItem[]
}

export interface TableStat {
  table: string
  rows: number
  checksum: number | null
  maxId: number | null
}

export interface UploadPreview {
  localDatabase: string
  localCollation: string
  cloudDatabase: string
  cloudCollation: string
  localSchema: number
  cloudSchema: number | null
  localRows: number
  cloudRows: number
  localSizeMb: number
  blockedReason: string | null
}

export interface CompareResult {
  equal: boolean
  checkedAt: string
  tables: { table: string; local: TableStat; cloud: TableStat; equal: boolean }[]
}

export interface DownloadPreview {
  localDatabase: string
  cloudDatabase: string
  localSchema: number
  cloudSchema: number | null
  localRows: number
  cloudRows: number
  openConflicts: number
  blockedReason: string | null
}

export interface DownloadResult {
  compare: CompareResult
  requeuedInbox: number
  resolvedConflicts: number
}

export interface ColumnInfo {
  name: string
  type: string
  identity: boolean
  computed: boolean
}

export const q = (name: string) => `[${name.replace(/]/g, ']]')}]`

export async function columns(db: Queryable, table: string): Promise<ColumnInfo[]> {
  const rows = await db.query<{ name: string; type: string; is_identity: boolean; is_computed: boolean }>(
    `SELECT c.name, t.name AS type, c.is_identity, c.is_computed
       FROM sys.columns c JOIN sys.types t ON t.user_type_id = c.user_type_id
      WHERE c.object_id = OBJECT_ID(@t) ORDER BY c.column_id`,
    { t: `dbo.${table}` }
  )
  return rows.map((r) => ({ name: r.name, type: r.type, identity: !!r.is_identity, computed: !!r.is_computed }))
}

/** Columns that hold data (not computed, not the per-database row version). */
export const dataColumns = (cols: ColumnInfo[]) => cols.filter((c) => !c.computed && c.type !== 'timestamp')

/** SELECT expression that turns every value into something the parameter binder can send back unchanged. */
export function portable(c: ColumnInfo): string {
  if (c.type === 'date') return `CONVERT(VARCHAR(10), ${q(c.name)}, 23) AS ${q(c.name)}`
  if (/^datetime/.test(c.type)) return `CONVERT(VARCHAR(33), ${q(c.name)}, 126) AS ${q(c.name)}`
  if (c.type === 'uniqueidentifier') return `CONVERT(VARCHAR(36), ${q(c.name)}) AS ${q(c.name)}`
  return q(c.name)
}

async function schemaVersion(db: Queryable): Promise<number | null> {
  const exists = await db.one<{ id: number | null }>(`SELECT OBJECT_ID('dbo.schema_migrations') AS id`)
  if (exists?.id == null) return null // empty database: nothing created yet
  const r = await db.one<{ v: number | null }>(`SELECT MAX(version) AS v FROM dbo.schema_migrations`)
  return r?.v ?? null
}

async function collation(db: Queryable): Promise<string> {
  const r = await db.one<{ c: string }>(`SELECT CAST(DATABASEPROPERTYEX(DB_NAME(), 'Collation') AS NVARCHAR(128)) AS c`)
  return r?.c ?? ''
}

async function totalRows(db: Queryable): Promise<number> {
  const existing = await db.query<{ name: string }>(`SELECT name FROM sys.tables WHERE schema_id = SCHEMA_ID('dbo')`)
  const names = new Set(existing.map((r) => r.name))
  let n = 0
  for (const t of REPLICATED_TABLES) {
    if (!names.has(t)) continue
    const r = await db.one<{ n: number }>(`SELECT COUNT_BIG(*) AS n FROM dbo.${q(t)}`)
    n += r?.n ?? 0
  }
  return n
}

export async function tableStats(db: Queryable): Promise<TableStat[]> {
  const out: TableStat[] = []
  for (const t of REPLICATED_TABLES) {
    const cols = dataColumns(await columns(db, t))
    if (cols.length === 0) {
      out.push({ table: t, rows: 0, checksum: null, maxId: null }) // table not created yet (empty cloud)
      continue
    }
    const hasId = cols.some((c) => c.name === 'id')
    // BINARY_CHECKSUM works on the stored bytes, so the result does not depend on the collation
    const r = await db.one<{ n: number; c: number | null; m: number | null }>(
      `SELECT COUNT_BIG(*) AS n, CHECKSUM_AGG(BINARY_CHECKSUM(${cols.map((c) => q(c.name)).join(', ')})) AS c,
              ${hasId ? 'MAX(id)' : 'NULL'} AS m
         FROM dbo.${q(t)}`
    )
    out.push({ table: t, rows: r?.n ?? 0, checksum: r?.c ?? null, maxId: r?.m ?? null })
  }
  return out
}

export class CloudDatabase {
  private constructor(
    readonly db: Database,
    readonly cfg: DbConfig
  ) {}

  static async open(cfg: DbConfig): Promise<CloudDatabase> {
    if (!cfg.hosted || !cfg.auth) throw new AppError('بيانات الاتصال بالسحابة غير مكتملة')
    return new CloudDatabase(await Database.open(cfg), cfg)
  }

  close(): Promise<void> {
    return this.db.close()
  }

  /**
   * Tries, from this computer, everything the plan needs from the hosted database. Every test object is
   * created inside one transaction that is always rolled back, so nothing is left behind.
   * The only lasting change: it turns on READ_COMMITTED_SNAPSHOT if allowed (the app needs it).
   */
  async check(local?: Queryable): Promise<CloudCheckReport> {
    const items: CloudCheckItem[] = []
    const add = (key: string, label: string, ok: boolean, required: boolean, detail = '') => items.push({ key, label, ok, required, detail })
    const db = this.db

    add('connect', 'الاتصال من الجهاز ده بالسحابة، بشكل مشفر', true, true, 'الاتصال نجح، والتشفير إجباري في إعدادات الاتصال')

    const times: number[] = []
    for (let i = 0; i < 5; i++) {
      const t0 = Date.now()
      await db.one('SELECT 1 AS ok')
      times.push(Date.now() - t0)
    }
    const avg = Math.round(times.reduce((a, b) => a + b, 0) / times.length)
    add('latency', 'سرعة الرد', avg < 1000, false, `متوسط ${avg} مللي ثانية لكل طلب`)

    const ver = await db.one<{ v: string; ed: string }>(
      `SELECT CAST(SERVERPROPERTY('ProductVersion') AS NVARCHAR(50)) AS v, CAST(SERVERPROPERTY('Edition') AS NVARCHAR(100)) AS ed`
    )
    add('version', 'إصدار السيرفر', true, false, `${ver?.v ?? '?'} — ${ver?.ed ?? '?'}`)

    const cloudColl = await collation(db)
    if (local) {
      const localColl = await collation(local)
      add(
        'collation',
        'ترتيب الحروف في السحابة والمحل',
        true,
        false,
        cloudColl === localColl
          ? `متطابق: ${cloudColl}`
          : `المحل: ${localColl} — السحابة: ${cloudColl}. النصوص العربي بتتحفظ صح في الاتنين، الفرق بس في ترتيب الأسماء أبجدياً`
      )
    } else add('collation', 'ترتيب الحروف في السحابة', true, false, cloudColl)

    const size = await db.one<{ used: number; max: number | null }>(
      `SELECT CAST(SUM(CASE WHEN type = 0 THEN FILEPROPERTY(name, 'SpaceUsed') ELSE 0 END) * 8 / 1024 AS BIGINT) AS used,
              CAST(MAX(CASE WHEN type = 0 AND max_size > 0 THEN max_size * 8 / 1024 END) AS BIGINT) AS max
         FROM sys.database_files`
    )
    add('size', 'المساحة المستخدمة في السحابة', true, false, `${size?.used ?? 0} ميجا${size?.max ? ` من ${size.max} ميجا` : ''}`)

    const rcsi = await db.enableSnapshotReads()
    add(
      'rcsi',
      'القراية من غير ما تستنى الكتابة',
      rcsi,
      true,
      rcsi ? 'شغالة' : 'مش مسموح نشغلها من هنا. اطلب من الدعم تشغيل الخاصية دي على القاعدة'
    )

    const canUsers = await db.one<{ p: number }>(`SELECT HAS_PERMS_BY_NAME(DB_NAME(), 'DATABASE', 'ALTER ANY USER') AS p`)
    add(
      'users',
      'عمل حسابات بصلاحيات محدودة من جوه القاعدة',
      canUsers?.p === 1,
      false,
      canUsers?.p === 1 ? 'مسموح' : 'مش مسموح من جوه القاعدة. هنعمل الحسابات الإضافية من لوحة تحكم الاستضافة بدل كده'
    )

    // Everything below runs in a transaction that is rolled back at the end.
    const steps: [string, string, boolean, (t: Queryable) => Promise<string | void>][] = [
      ['schema', 'عمل قسم منفصل لجداول الموقع', true, async (t) => void (await t.exec(`EXEC('CREATE SCHEMA zz_almostafa_check')`))],
      [
        'table',
        'عمل جدول برقم فريد ورقم نسخة',
        true,
        async (t) =>
          void (await t.exec(`CREATE TABLE zz_almostafa_check.t (
             id INT IDENTITY(1,1) PRIMARY KEY,
             uid UNIQUEIDENTIFIER NOT NULL DEFAULT NEWSEQUENTIALID(),
             name NVARCHAR(100) NOT NULL,
             parent_id INT NULL REFERENCES zz_almostafa_check.t(id),
             row_ver ROWVERSION)`))
      ],
      [
        'arabic',
        'حفظ وقراية نص عربي',
        true,
        async (t) => {
          const text = 'المصطفى للأقمشة — صوف إنجليزي كحلي ١٢٣'
          await t.exec(`INSERT INTO zz_almostafa_check.t(name) VALUES (@n)`, { n: text })
          const r = await t.one<{ name: string }>(`SELECT TOP 1 name FROM zz_almostafa_check.t ORDER BY id DESC`)
          if (r?.name !== text) throw new Error('النص رجع مختلف عن اللي اتحفظ')
          return 'النص رجع زي ما اتحفظ بالظبط'
        }
      ],
      [
        'trigger',
        'حماية السجلات المالية من التعديل',
        true,
        async (t) =>
          void (await t.exec(
            `CREATE TRIGGER zz_almostafa_check.trg_t ON zz_almostafa_check.t INSTEAD OF DELETE AS BEGIN SET NOCOUNT ON; THROW 50001, N'protected', 1; END`
          ))
      ],
      [
        'procedure',
        'الإجراءات المشتركة جوه القاعدة',
        true,
        async (t) => {
          await t.exec(`CREATE PROCEDURE zz_almostafa_check.p @x INT AS BEGIN SET NOCOUNT ON; SELECT @x * 2 AS y; END`)
          const r = await t.one<{ y: number }>(`EXEC zz_almostafa_check.p @x = 21`)
          if (r?.y !== 42) throw new Error('الإجراء رجع نتيجة غلط')
        }
      ],
      [
        'session',
        'إذن خاص للمزامنة جوه الاتصال',
        true,
        async (t) => {
          await t.exec(`EXEC sp_set_session_context @key = N'almostafa_check', @value = 1`)
          const r = await t.one<{ v: number }>(`SELECT CAST(SESSION_CONTEXT(N'almostafa_check') AS INT) AS v`)
          await t.exec(`EXEC sp_set_session_context @key = N'almostafa_check', @value = NULL`)
          if (r?.v !== 1) throw new Error('القيمة ما اتحفظتش')
        }
      ],
      [
        'applock',
        'قفل المزامنة',
        true,
        async (t) => {
          const r = await t.one<{ rc: number }>(
            `DECLARE @rc INT; EXEC @rc = sp_getapplock @Resource = N'almostafa_check', @LockMode = 'Exclusive', @LockOwner = 'Transaction', @LockTimeout = 5000; SELECT @rc AS rc`
          )
          if ((r?.rc ?? -1) < 0) throw new Error(`القفل رجع ${r?.rc}`)
        }
      ],
      [
        'upload',
        'رفع البيانات بنفس الأرقام (للرفع من المحل)',
        true,
        async (t) => {
          await t.exec(`ALTER TABLE zz_almostafa_check.t NOCHECK CONSTRAINT ALL`)
          await t.exec(`DISABLE TRIGGER ALL ON zz_almostafa_check.t`)
          await t.exec(`DELETE FROM zz_almostafa_check.t`)
          await t.exec(`SET IDENTITY_INSERT zz_almostafa_check.t ON`)
          await t.exec(`INSERT INTO zz_almostafa_check.t(id, name, parent_id) VALUES (10, N'أ', 11), (11, N'ب', NULL)`)
          await t.exec(`SET IDENTITY_INSERT zz_almostafa_check.t OFF`)
          await t.exec(`ENABLE TRIGGER ALL ON zz_almostafa_check.t`)
          await t.exec(`ALTER TABLE zz_almostafa_check.t WITH CHECK CHECK CONSTRAINT ALL`)
          await t.exec(`DBCC CHECKIDENT ('zz_almostafa_check.t', RESEED, 11) WITH NO_INFOMSGS`)
        }
      ]
    ]

    let failedAt = -1
    await db
      .tx(async (t) => {
        for (let i = 0; i < steps.length; i++) {
          const [key, label, required, fn] = steps[i]
          try {
            const detail = await fn(t)
            add(key, label, true, required, detail || 'مسموح')
          } catch (e) {
            failedAt = i
            add(key, label, false, required, (e as Error).message)
            break
          }
        }
        throw new RollbackSignal()
      })
      .catch((e) => {
        if (!(e instanceof RollbackSignal) && !/RollbackSignal/.test(String((e as Error)?.name))) throw e
      })
    if (failedAt >= 0)
      for (const [key, label, required] of steps.slice(failedAt + 1)) add(key, label, false, required, 'ما اتجربش لأن اللي قبله فشل')

    return { ok: items.every((i) => i.ok || !i.required), checkedAt: new Date().toISOString(), items }
  }

  async preview(local: Database, localName: string): Promise<UploadPreview> {
    const [localCollation, cloudCollation, localSchema, cloudSchema, localRows, cloudRows] = await Promise.all([
      collation(local),
      collation(this.db),
      schemaVersion(local),
      schemaVersion(this.db),
      totalRows(local),
      totalRows(this.db)
    ])
    const size = await local.one<{ mb: number }>(
      `SELECT CAST(SUM(CASE WHEN type = 0 THEN FILEPROPERTY(name, 'SpaceUsed') ELSE 0 END) * 8 / 1024 AS BIGINT) AS mb FROM sys.database_files`
    )
    let blockedReason: string | null = null
    if (isNonProductionDatabase(localName)) blockedReason = `السيستم فاتح على قاعدة التجربة "${localName}". افتحه على قاعدة المحل الحقيقية الأول.`
    else if ((localSchema ?? 0) < SCHEMA_VERSION) blockedReason = 'قاعدة المحل محتاجة تحديث. اقفل السيستم وافتحه تاني.'
    else if (cloudSchema !== null && cloudSchema > SCHEMA_VERSION) blockedReason = 'السحابة على نسخة أحدث من البرنامج اللي على الجهاز ده. حدث السيستم في المحل الأول.'
    return {
      localDatabase: localName,
      localCollation,
      cloudDatabase: this.cfg.database,
      cloudCollation,
      localSchema: localSchema ?? 0,
      cloudSchema,
      localRows,
      cloudRows,
      localSizeMb: size?.mb ?? 0,
      blockedReason
    }
  }

  /**
   * Replaces every business table in the cloud with the shop's rows. One transaction: all or nothing.
   * Returns the comparison made right after, so the screen can show "متطابق".
   */
  async uploadFrom(local: Database, localName: string, confirm: string): Promise<CompareResult> {
    if (confirm.trim() !== UPLOAD_CONFIRM_WORD) throw new AppError(`اكتب كلمة "${UPLOAD_CONFIRM_WORD}" للتأكيد`)
    const pre = await this.preview(local, localName)
    if (pre.blockedReason) throw new AppError(pre.blockedReason)

    // same tables and columns on both sides (creates the schema on an empty cloud database)
    await migrate(this.db)

    // read everything first (the shop is local and fast), then write to the cloud in one go
    const data: { table: string; cols: ColumnInfo[]; rows: Record<string, unknown>[] }[] = []
    for (const t of REPLICATED_TABLES) {
      const cols = dataColumns(await columns(local, t))
      const cloudCols = new Set(dataColumns(await columns(this.db, t)).map((c) => c.name))
      const missing = cols.filter((c) => !cloudCols.has(c.name))
      if (missing.length) throw new AppError(`جدول ${t} في السحابة ناقصه أعمدة: ${missing.map((c) => c.name).join('، ')}`)
      const order = cols.some((c) => c.name === 'id') ? 'ORDER BY id' : ''
      const rows = await local.query(`SELECT ${cols.map(portable).join(', ')} FROM dbo.${q(t)} ${order}`)
      data.push({ table: t, cols, rows })
    }

    await this.db.tx(async (t) => {
      await t.exec(`SET XACT_ABORT ON`)
      for (const { table } of data) {
        await t.exec(`ALTER TABLE dbo.${q(table)} NOCHECK CONSTRAINT ALL`)
        await t.exec(`DISABLE TRIGGER ALL ON dbo.${q(table)}`)
      }
      for (const { table } of [...data].reverse()) await t.exec(`DELETE FROM dbo.${q(table)}`)
      for (const { table, cols, rows } of data) {
        const identity = cols.some((c) => c.identity)
        if (identity) await t.exec(`SET IDENTITY_INSERT dbo.${q(table)} ON`)
        // SQL Server accepts at most 2100 parameters per request
        const perRow = cols.length
        const batch = Math.max(1, Math.min(500, Math.floor(2000 / perRow)))
        for (let i = 0; i < rows.length; i += batch) {
          const chunk = rows.slice(i, i + batch)
          const params: Record<string, string | number | boolean | null> = {}
          const values = chunk.map((row, r) =>
            `(${cols
              .map((c, k) => {
                const name = `p${r}_${k}`
                params[name] = row[c.name] as string | number | boolean | null
                return `@${name}`
              })
              .join(', ')})`
          )
          await t.exec(`INSERT INTO dbo.${q(table)} (${cols.map((c) => q(c.name)).join(', ')}) VALUES ${values.join(', ')}`, params)
        }
        if (identity) {
          await t.exec(`SET IDENTITY_INSERT dbo.${q(table)} OFF`)
          const max = rows.reduce((m, r) => Math.max(m, Number(r.id ?? 0)), 0)
          await t.exec(`DBCC CHECKIDENT ('dbo.${table}', RESEED, ${max}) WITH NO_INFOMSGS`)
        }
      }
      for (const { table } of data) {
        await t.exec(`ENABLE TRIGGER ALL ON dbo.${q(table)}`)
        // re-validates every relation: a broken copy fails here and nothing is kept
        await t.exec(`ALTER TABLE dbo.${q(table)} WITH CHECK CHECK CONSTRAINT ALL`)
      }
      // new rows made in the cloud get ids from the cloud range (SH-000001), never a future shop id
      await ensureCloudIdRange(t)
      await t.exec(
        `MERGE dbo.sync_devices AS d USING (SELECT 'SHOP' AS device) AS s ON d.device = s.device
         WHEN MATCHED THEN UPDATE SET last_upload_at = SYSDATETIME(), schema_version = @v
         WHEN NOT MATCHED THEN INSERT (device, role, schema_version, last_upload_at) VALUES ('SHOP', 'SHOP', @v, SYSDATETIME());`,
        { v: SCHEMA_VERSION }
      )
    })
    return this.compareWith(local)
  }

  async downloadPreview(local: Database, localName: string): Promise<DownloadPreview> {
    const [localSchema, cloudSchema, localRows, cloudRows, localConflicts, cloudConflicts] = await Promise.all([
      schemaVersion(local),
      schemaVersion(this.db),
      totalRows(local),
      totalRows(this.db),
      local.one<{ n: number }>(`SELECT COUNT(*) AS n FROM dbo.sync_op_queue WHERE state = 'CONFLICT'`).catch(() => ({ n: 0 })),
      this.db
        .one<{ n: number }>(`SELECT COUNT(*) AS n FROM dbo.sync_conflicts WHERE resolved_at IS NULL AND device = 'SHOP'`)
        .catch(() => ({ n: 0 }))
    ])
    let blockedReason: string | null = null
    if (isNonProductionDatabase(localName)) blockedReason = `السيستم فاتح على قاعدة التجربة "${localName}". افتحه على قاعدة المحل الحقيقية الأول.`
    else if (cloudSchema === null || cloudRows === 0) blockedReason = 'السحابة فاضية وما فيهاش بيانات تتسحب.'
    else if ((localSchema ?? 0) < SCHEMA_VERSION) blockedReason = 'قاعدة المحل محتاجة تحديث. اقفل السيستم وافتحه تاني.'
    else if (cloudSchema > SCHEMA_VERSION) blockedReason = 'السحابة على نسخة أحدث من البرنامج اللي على الجهاز ده. حدث السيستم في المحل الأول.'
    return {
      localDatabase: localName,
      cloudDatabase: this.cfg.database,
      localSchema: localSchema ?? 0,
      cloudSchema,
      localRows,
      cloudRows,
      openConflicts: Math.max(localConflicts?.n ?? 0, cloudConflicts?.n ?? 0),
      blockedReason
    }
  }

  /**
   * Replaces every business table in the shop's local database with the cloud's rows (e.g. after a hard drive
   * replacement). Runs in ONE local transaction, resets the shop's identity range and pull mark, clears the
   * stale queue, resolves open shop conflicts in the cloud, and optionally re-queues any app_inbox messages
   * that were processed during those conflicts so no mobile operations are lost.
   */
  async downloadTo(
    local: Database,
    localName: string,
    confirm: string,
    opts?: { requeueFailedInbox?: boolean }
  ): Promise<DownloadResult> {
    if (confirm.trim() !== UPLOAD_CONFIRM_WORD) throw new AppError(`اكتب كلمة "${UPLOAD_CONFIRM_WORD}" للتأكيد`)
    const pre = await this.downloadPreview(local, localName)
    if (pre.blockedReason) throw new AppError(pre.blockedReason)

    // ensure cloud has latest schema columns so both sides match
    await migrate(this.db)

    // capture cloud rowversion mark BEFORE reading rows so any concurrent cloud edit is picked up by the next pull
    const markRow = await this.db.one<{ v: string }>(`SELECT CONVERT(VARCHAR(18), MIN_ACTIVE_ROWVERSION(), 1) AS v`)
    const mark = markRow!.v

    // check earliest open shop conflict on the cloud (using cloud server clock, same clock as app_inbox.done_at)
    const conflictSpan = await this.db
      .one<{ earliest: string | null; n: number }>(
        `SELECT CONVERT(VARCHAR(19), MIN(created_at), 120) AS earliest, COUNT(*) AS n
           FROM dbo.sync_conflicts
          WHERE resolved_at IS NULL AND device = 'SHOP'`
      )
      .catch(() => ({ earliest: null, n: 0 }))

    // read all replicated tables from the cloud first, before touching the local database
    const data: { table: string; cols: ColumnInfo[]; rows: Record<string, unknown>[] }[] = []
    for (const t of REPLICATED_TABLES) {
      const cloudCols = dataColumns(await columns(this.db, t))
      const localColSet = new Set(dataColumns(await columns(local, t)).map((c) => c.name))
      const cols = cloudCols.filter((c) => localColSet.has(c.name))
      const order = cols.some((c) => c.name === 'id') ? 'ORDER BY id' : ''
      const rows = await this.db.query(`SELECT ${cols.map(portable).join(', ')} FROM dbo.${q(t)} ${order}`)
      data.push({ table: t, cols, rows })
    }

    await local.tx(async (t) => {
      await t.exec(`SET XACT_ABORT ON`)
      for (const { table } of data) {
        await t.exec(`ALTER TABLE dbo.${q(table)} NOCHECK CONSTRAINT ALL`)
        await t.exec(`DISABLE TRIGGER ALL ON dbo.${q(table)}`)
      }
      for (const { table } of [...data].reverse()) await t.exec(`DELETE FROM dbo.${q(table)}`)
      for (const { table, cols, rows } of data) {
        const identity = cols.some((c) => c.identity)
        if (identity) await t.exec(`SET IDENTITY_INSERT dbo.${q(table)} ON`)
        const perRow = Math.max(1, cols.length)
        const batch = Math.max(1, Math.min(500, Math.floor(2000 / perRow)))
        for (let i = 0; i < rows.length; i += batch) {
          const chunk = rows.slice(i, i + batch)
          const params: Record<string, string | number | boolean | null> = {}
          const values = chunk.map((row, r) =>
            `(${cols
              .map((c, k) => {
                const name = `p${r}_${k}`
                params[name] = row[c.name] as string | number | boolean | null
                return `@${name}`
              })
              .join(', ')})`
          )
          await t.exec(`INSERT INTO dbo.${q(table)} (${cols.map((c) => q(c.name)).join(', ')}) VALUES ${values.join(', ')}`, params)
        }
        if (identity) {
          await t.exec(`SET IDENTITY_INSERT dbo.${q(table)} OFF`)
          const maxShopId = rows.reduce((m, r) => {
            const id = Number(r.id ?? 0)
            return id < CLOUD_ID_BASE ? Math.max(m, id) : m
          }, 0)
          if (maxShopId > 0) {
            await t.exec(`DBCC CHECKIDENT ('dbo.${table}', RESEED, ${maxShopId}) WITH NO_INFOMSGS`)
          } else {
            await t.exec(
              `IF EXISTS (SELECT 1 FROM sys.identity_columns WHERE object_id = OBJECT_ID('dbo.${table}') AND last_value IS NOT NULL)
                 DBCC CHECKIDENT ('dbo.${table}', RESEED, 0) WITH NO_INFOMSGS`
            )
          }
        }
      }
      await restoreShopIdRange(t)
      for (const { table } of data) {
        await t.exec(`ENABLE TRIGGER ALL ON dbo.${q(table)}`)
        await t.exec(`ALTER TABLE dbo.${q(table)} WITH CHECK CHECK CONSTRAINT ALL`)
      }
      await t.exec(`DELETE FROM dbo.sync_op_queue`)
      for (const [k, v] of [
        ['pull_rv', mark],
        ['recording', '1']
      ] as const) {
        await t.exec(
          `MERGE dbo.sync_state AS s USING (SELECT @k AS k) AS x ON s.k = x.k
           WHEN MATCHED THEN UPDATE SET v = @v, updated_at = SYSDATETIME()
           WHEN NOT MATCHED THEN INSERT (k, v) VALUES (@k, @v);`,
          { k, v }
        )
      }
    })

    // resolve open shop conflicts on the cloud and re-queue any mobile inbox messages affected by those conflicts
    let resolvedConflicts = 0
    let requeuedInbox = 0
    if ((conflictSpan?.n ?? 0) > 0) {
      resolvedConflicts = await this.db
        .exec(
          `UPDATE dbo.sync_conflicts
              SET resolution = 'DOWNLOAD_FROM_CLOUD', resolved_by = 'SHOP', resolved_at = SYSDATETIME()
            WHERE resolved_at IS NULL AND device = 'SHOP'`
        )
        .catch(() => 0)
      if (opts?.requeueFailedInbox !== false && conflictSpan?.earliest) {
        requeuedInbox = await this.db
          .exec(
            `UPDATE dbo.app_inbox
                SET state = 'NEW', result = NULL, error = NULL, done_at = NULL
              WHERE state IN ('DONE', 'REJECTED')
                AND done_at >= DATEADD(MINUTE, -5, CONVERT(DATETIME2(0), @since, 120))`,
            { since: conflictSpan.earliest }
          )
          .catch(() => 0)
      }
    }

    const compare = await this.compareWith(local)
    return { compare, requeuedInbox, resolvedConflicts }
  }

  async compareWith(local: Queryable): Promise<CompareResult> {
    const [a, b] = await Promise.all([tableStats(local), tableStats(this.db)])
    const tables = a.map((l, i) => {
      const c = b[i]
      return { table: l.table, local: l, cloud: c, equal: l.rows === c.rows && l.checksum === c.checksum && l.maxId === c.maxId }
    })
    return { equal: tables.every((t) => t.equal), checkedAt: new Date().toISOString(), tables }
  }
}

class RollbackSignal extends Error {
  constructor() {
    super('rollback')
    this.name = 'RollbackSignal'
  }
}
