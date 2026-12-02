/**
 * Cloud database (phase 1): compatibility check, full upload from the shop copy, comparison, and the
 * home computer reading the cloud. The "cloud" here is a second database on the test SQL Server, opened
 * with its own SQL login that is only db_owner of that database (like a hosted database).
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { CloudDatabase, UPLOAD_CONFIRM_WORD, isNonProductionDatabase } from '../src/main/cloud/clouddb'
import { connectionString, withMaster, type DbConfig, type Queryable } from '../src/main/db/sqlserver'
import { CLOUD_ID_BASE, REPLICATED_TABLES } from '../src/main/db/schema'
import { createServices, type Services } from '../src/main/services'
import { TEST_AUTH, TEST_CFG, egp, m } from './helpers'

const LOCAL: DbConfig = { ...TEST_CFG, database: 'AlmostafaStore_ShopCopy' }
const CLOUD_DB = 'AlmostafaCloudCheck'
const CLOUD_USER = 'almostafa_cloud_test'
const CLOUD_PASSWORD = 'Cl0ud;Pa}ss_' + Math.random().toString(36).slice(2, 10)
const CLOUD: DbConfig = {
  server: TEST_CFG.server,
  database: CLOUD_DB,
  hosted: true,
  trustServerCertificate: true, // the test server has a self-signed certificate
  auth: { user: CLOUD_USER, password: CLOUD_PASSWORD }
}
const D = '2026-11-28'

let shop: Services
let cloud: CloudDatabase

async function dropDb(name: string): Promise<void> {
  await withMaster(TEST_CFG, (q) =>
    q.exec(
      `IF DB_ID(@db) IS NOT NULL
       BEGIN
         DECLARE @s NVARCHAR(MAX) = N'ALTER DATABASE ' + QUOTENAME(@db) + N' SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ' + QUOTENAME(@db);
         EXEC(@s);
       END`,
      { db: name }
    )
  )
}

/** An empty database with a login that owns only that database, like the hosting control panel makes. */
async function makeHostedDb(): Promise<void> {
  await dropDb(CLOUD_DB)
  await withMaster(TEST_CFG, async (q) => {
    await q.exec(`IF SUSER_ID(@u) IS NOT NULL EXEC('DROP LOGIN ' + @u)`, { u: CLOUD_USER })
    await q.exec(`EXEC('CREATE DATABASE ' + @db)`, { db: CLOUD_DB })
    await q.exec(
      `DECLARE @s NVARCHAR(MAX) = N'CREATE LOGIN ' + QUOTENAME(@u) + N' WITH PASSWORD = ' + QUOTENAME(@p, '''') + N', CHECK_POLICY = OFF;
         USE ' + QUOTENAME(@db) + N'; CREATE USER ' + QUOTENAME(@u) + N' FOR LOGIN ' + QUOTENAME(@u) + N'; ALTER ROLE db_owner ADD MEMBER ' + QUOTENAME(@u) + N';';
       EXEC(@s);`,
      { u: CLOUD_USER, p: CLOUD_PASSWORD, db: CLOUD_DB }
    )
  })
}

async function shopActivity(s: Services, suffix: string): Promise<{ saleId: number }> {
  const f = await s.inventory.create({
    sku: `W-${suffix}`,
    name: `صوف إنجليزي كحلي ${suffix}`,
    typeName: 'صوف',
    purchaseCost: egp(150),
    sellPrice: egp(250),
    initialQty: m(20),
    lowStockQty: m(10),
    date: D
  })
  await s.purchases.create({ date: D, lines: [{ fabricId: f.id, qty: m(30), unitCost: egp(170) }] })
  const sale = await s.sales.create({ date: D, customerName: 'أحمد علي', customerPhone: '01000000001', lines: [{ fabricId: f.id, qty: m(5), unitPrice: egp(230) }] })
  const second = await s.sales.create({ date: D, customerName: 'محمود', lines: [{ fabricId: f.id, qty: m(2), unitPrice: egp(240) }] })
  await s.sales.reverse({ id: second.id, date: D, reason: 'مرتجع' }) // self references in both directions
  const order = await s.tailoring.save({
    customerName: 'محمد علي',
    customerPhone: '01001234567',
    description: 'بدلة',
    fabricSource: 'STORE',
    suitPrice: egp(6000),
    tailorFee: egp(1500),
    extraCosts: 0,
    orderDate: D,
    dueDate: '2026-12-20',
    measurements: 'صدر 104',
    lines: [{ fabricId: f.id, qty: m(3.2) }],
    deposit: egp(2000)
  } as never)
  void order
  const cats = await s.expenses.categories(false)
  await s.expenses.create({ categoryId: cats[0].id, name: 'إيجار ديسمبر', amount: egp(3000), date: D } as never)
  return { saleId: sale.id }
}

beforeAll(async () => {
  await dropDb(LOCAL.database)
  shop = await createServices(LOCAL, () => ({ dir: '/tmp/almostafa-test-backups', keepAuto: 5, mirrorDir: null }))
  await makeHostedDb()
  cloud = await CloudDatabase.open(CLOUD)
})

afterAll(async () => {
  await cloud?.close()
  await shop?.db.close()
})

describe('connection settings', () => {
  it('quotes the password so ; and } cannot break the connection string', () => {
    const cs = connectionString({ server: 'db1.public.example', database: 'db1', hosted: true, auth: { user: 'u', password: 'a;b}c' } })
    expect(cs).toContain('Pwd={a;b}}c};')
    expect(cs).toContain('Encrypt=yes;')
    expect(cs).toContain('TrustServerCertificate=no;')
    expect(cs).not.toContain('Trusted_Connection')
  })

  it('keeps Windows authentication for the local shop database', () => {
    const cs = connectionString({ server: '.\\SQL2025', database: 'AlmostafaStore' })
    expect(cs).toContain('Trusted_Connection=yes;')
    expect(cs).not.toContain('Encrypt=yes')
  })

  it('never shows the password in a connection error', async () => {
    const bad: DbConfig = { ...CLOUD, auth: { user: 'nobody_here', password: 'S3cret;Value' } }
    const err = await CloudDatabase.open(bad).catch((e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    expect((err as Error).message).not.toContain('S3cret;Value')
  })

  it('refuses demo and test databases', () => {
    expect(isNonProductionDatabase('AlmostafaStore_Demo')).toBe(true)
    expect(isNonProductionDatabase('AlmostafaStore_Test')).toBe(true)
    expect(isNonProductionDatabase('AlmostafaStore')).toBe(false)
  })
})

describe('schema 4: global ids and row versions', () => {
  it('adds uid and row_ver to every replicated table, and the sync tables', async () => {
    for (const t of REPLICATED_TABLES) {
      const cols = await shop.db.query<{ name: string }>(`SELECT name FROM sys.columns WHERE object_id = OBJECT_ID(@t)`, { t: `dbo.${t}` })
      const names = cols.map((c) => c.name)
      expect(names, t).toContain('row_ver')
      if (t !== 'settings') expect(names, t).toContain('uid')
    }
    for (const t of ['sync_op_queue', 'sync_applied_ops', 'sync_conflicts', 'sync_state', 'sync_devices']) {
      const r = await shop.db.one<{ id: number | null }>(`SELECT OBJECT_ID(@t) AS id`, { t: `dbo.${t}` })
      expect(r?.id, t).not.toBeNull()
    }
  })

  it('gives each new record its own uid and keeps the protections', async () => {
    const { saleId } = await shopActivity(shop, '01')
    const rows = await shop.db.query<{ uid: string }>(`SELECT uid FROM dbo.sales`)
    expect(new Set(rows.map((r) => r.uid)).size).toBe(rows.length)
    await expect(shop.db.exec(`DELETE FROM dbo.sales WHERE id = @id`, { id: saleId })).rejects.toThrow()
    await expect(shop.db.exec(`UPDATE dbo.stock_movements SET note = N'x'`)).rejects.toThrow()
  })
})

describe('cloud check', () => {
  it('passes every required item on a db_owner-only login, with Arabic text intact', async () => {
    const r = await cloud.check(shop.db)
    const failed = r.items.filter((i) => !i.ok && i.required)
    expect(failed, JSON.stringify(failed)).toEqual([])
    expect(r.ok).toBe(true)
    expect(r.items.find((i) => i.key === 'arabic')?.ok).toBe(true)
    expect(r.items.find((i) => i.key === 'collation')?.detail).toContain('SQL_Latin1_General_CP1_CI_AS')
  })

  it('leaves nothing behind', async () => {
    const r = await cloud.db.one<{ n: number }>(`SELECT COUNT(*) AS n FROM sys.schemas WHERE name = 'zz_almostafa_check'`)
    expect(r?.n).toBe(0)
  })
})

describe('upload from the shop', () => {
  it('shows what will be uploaded, and blocks a demo database', async () => {
    const p = await cloud.preview(shop.db, 'AlmostafaStore')
    expect(p.blockedReason).toBeNull()
    expect(p.localRows).toBeGreaterThan(10)
    expect(p.cloudRows).toBe(0)
    const demo = await cloud.preview(shop.db, 'AlmostafaStore_Demo')
    expect(demo.blockedReason).toContain('التجربة')
    await expect(cloud.uploadFrom(shop.db, 'AlmostafaStore_Demo', UPLOAD_CONFIRM_WORD)).rejects.toThrow()
  })

  it('needs the confirmation word', async () => {
    await expect(cloud.uploadFrom(shop.db, 'AlmostafaStore', 'yes')).rejects.toThrow(UPLOAD_CONFIRM_WORD)
  })

  it('copies every table with the same ids, invoice numbers and Arabic text', async () => {
    const r = await cloud.uploadFrom(shop.db, 'AlmostafaStore', UPLOAD_CONFIRM_WORD)
    expect(r.tables.filter((t) => !t.equal)).toEqual([])
    expect(r.equal).toBe(true)
    const q = `SELECT invoice_no, customer_name, revenue, CONVERT(VARCHAR(36), uid) AS uid, business_date FROM dbo.sales ORDER BY id`
    const a = await shop.db.query(q)
    const b = await cloud.db.query(q)
    expect(b).toEqual(a)
    expect(b.map((x) => x.customer_name)).toContain('أحمد علي')
  })

  it('keeps the protections and relations valid in the cloud', async () => {
    await expect(cloud.db.exec(`DELETE FROM dbo.stock_movements`)).rejects.toThrow()
    const disabled = await cloud.db.one<{ n: number }>(`SELECT COUNT(*) AS n FROM sys.triggers WHERE is_disabled = 1`)
    expect(disabled?.n).toBe(0)
    const untrusted = await cloud.db.one<{ n: number }>(
      `SELECT (SELECT COUNT(*) FROM sys.foreign_keys WHERE is_not_trusted = 1 OR is_disabled = 1) + (SELECT COUNT(*) FROM sys.check_constraints WHERE is_not_trusted = 1 OR is_disabled = 1) AS n`
    )
    expect(untrusted?.n).toBe(0)
  })

  it('the home computer reads the same numbers from the cloud', async () => {
    const home = await createServices(CLOUD, () => ({ dir: '/tmp/almostafa-test-backups', keepAuto: 5, mirrorDir: null }))
    try {
      const range = { from: D, to: D }
      expect(await home.reports.summary(range)).toEqual(await shop.reports.summary(range))
      expect(await home.reports.inventory()).toEqual(await shop.reports.inventory())
      expect((await home.health.check(false)).ok).toBe(true)
    } finally {
      await home.db.close()
    }
  })

  it('new identities in the cloud start in the cloud range, never on a shop id', async () => {
    const r = await cloud.db.one<{ cur: number; mx: number }>(`SELECT IDENT_CURRENT('dbo.sales') AS cur, (SELECT MAX(id) FROM dbo.sales) AS mx`)
    expect(r!.mx).toBeLessThan(CLOUD_ID_BASE)
    expect(r!.cur).toBe(CLOUD_ID_BASE - 1)
  })

  it('compare finds a difference after a new sale in the shop, and a new upload fixes it (and removes cloud-only rows)', async () => {
    await shopActivity(shop, '02')
    // something written directly in the cloud (not allowed in this phase, but upload must still win)
    await cloud.db.exec(`INSERT INTO dbo.customers(name, phone) VALUES (N'عميل في السحابة بس', NULL)`)
    const before = await cloud.compareWith(shop.db)
    expect(before.equal).toBe(false)
    expect(before.tables.find((t) => t.table === 'sales')?.equal).toBe(false)
    const after = await cloud.uploadFrom(shop.db, 'AlmostafaStore', UPLOAD_CONFIRM_WORD)
    expect(after.equal).toBe(true)
    const extra = await cloud.db.one<{ n: number }>(`SELECT COUNT(*) AS n FROM dbo.customers WHERE name = N'عميل في السحابة بس'`)
    expect(extra?.n).toBe(0)
  })

  it('all or nothing: if the upload fails half way, the cloud stays exactly as it was', async () => {
    await shopActivity(shop, '03')
    const statsBefore = await cloud.compareWith(shop.db)
    const realTx = cloud.db.tx.bind(cloud.db)
    const spy = vi.spyOn(cloud.db, 'tx').mockImplementation(<T,>(fn: (q: Queryable) => Promise<T>) =>
      realTx((t) =>
        fn({
          ...t,
          query: t.query.bind(t),
          one: t.one.bind(t),
          multi: t.multi.bind(t),
          exec: async (text: string, params?: Record<string, never>) => {
            if (text.startsWith('INSERT INTO dbo.[tailoring_orders]')) throw new Error('انقطع الاتصال (تجربة)')
            return t.exec(text, params)
          }
        } as Queryable)
      )
    )
    await expect(cloud.uploadFrom(shop.db, 'AlmostafaStore', UPLOAD_CONFIRM_WORD)).rejects.toThrow('انقطع الاتصال')
    spy.mockRestore()
    const statsAfter = await cloud.compareWith(shop.db)
    expect(statsAfter.tables.map((t) => t.cloud)).toEqual(statsBefore.tables.map((t) => t.cloud))
    const disabled = await cloud.db.one<{ n: number }>(`SELECT COUNT(*) AS n FROM sys.triggers WHERE is_disabled = 1`)
    expect(disabled?.n).toBe(0)
    // and a normal upload afterwards works
    expect((await cloud.uploadFrom(shop.db, 'AlmostafaStore', UPLOAD_CONFIRM_WORD)).equal).toBe(true)
  })
})

void TEST_AUTH
