/**
 * Phase 2a: every shop change is saved with its queue row in one transaction, and the cloud can run the
 * same operation with the same code and get exactly the same rows (same ids, global ids and times).
 * The "cloud" is a second database with a db_owner-only SQL login, like the hosted one.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CloudDatabase, UPLOAD_CONFIRM_WORD } from '../src/main/cloud/clouddb'
import { withMaster, type DbConfig, type Queryable } from '../src/main/db/sqlserver'
import { REPLICATED_TABLES } from '../src/main/db/schema'
import { createServices, type Services } from '../src/main/services'
import { insertRow, record } from '../src/main/sync/context'
import { readQueue, recordOp, replayOp, type OpKind, type QueuedOp } from '../src/main/sync/ops'
import { isRecording, queueCounts, setRecording } from '../src/main/sync/queue'
import { TEST_CFG, egp, m } from './helpers'

const SHOP: DbConfig = { ...TEST_CFG, database: 'AlmostafaSyncShop' }
const CLOUD_DB = 'AlmostafaSyncCloud'
const CLOUD_USER = 'almostafa_sync_test'
const CLOUD_PASSWORD = 'Sy;nc}Pw_' + Math.random().toString(36).slice(2, 10)
const CLOUD: DbConfig = {
  server: TEST_CFG.server,
  database: CLOUD_DB,
  hosted: true,
  trustServerCertificate: true,
  auth: { user: CLOUD_USER, password: CLOUD_PASSWORD }
}
const D = '2026-12-01'
const BACKUP = () => ({ dir: '/tmp/almostafa-test-backups', keepAuto: 5, mirrorDir: null })

let shop: Services
let cloudSvc: Services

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

/** Every column of every business table, row by row, except the row version (which is per database). */
async function snapshot(db: Queryable): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {}
  for (const t of REPLICATED_TABLES) {
    const cols = await db.query<{ name: string; type: string }>(
      `SELECT c.name, ty.name AS type FROM sys.columns c JOIN sys.types ty ON ty.user_type_id = c.user_type_id
        WHERE c.object_id = OBJECT_ID(@t) AND c.name <> 'row_ver' ORDER BY c.column_id`,
      { t: `dbo.${t}` }
    )
    const list = cols
      .map((c) => (/date|time/.test(c.type) ? `CONVERT(VARCHAR(23), [${c.name}], 121) AS [${c.name}]` : c.type === 'uniqueidentifier' ? `CONVERT(VARCHAR(36), [${c.name}]) AS [${c.name}]` : `[${c.name}]`))
      .join(', ')
    out[t] = await db.query(`SELECT ${list} FROM dbo.${t} ORDER BY ${t === 'settings' ? 'k' : 'id'}`)
  }
  return out
}

const op = (kind: OpKind, payload: unknown) => recordOp(shop, kind, payload, 'SHOP', '0.1.0')

beforeAll(async () => {
  await dropDb(SHOP.database)
  shop = await createServices(SHOP, BACKUP)
  // existing shop data from before sync (phase 1), uploaded to the cloud as the starting point
  const f = await shop.inventory.create({ sku: 'OLD-1', name: 'كتان أبيض', typeName: 'كتان', purchaseCost: egp(80), sellPrice: egp(140), initialQty: m(40), date: '2026-11-20' })
  await shop.sales.create({ date: '2026-11-21', customerName: 'زبون قديم', lines: [{ fabricId: f.id, qty: m(3), unitPrice: egp(140) }] })
  await makeHostedDb()
  const cloud = await CloudDatabase.open(CLOUD)
  const up = await cloud.uploadFrom(shop.db, 'AlmostafaStore', UPLOAD_CONFIRM_WORD)
  expect(up.equal).toBe(true)
  await cloud.close()
  cloudSvc = await createServices(CLOUD, BACKUP)
}, 120_000)

afterAll(async () => {
  await cloudSvc?.db.close()
  await shop?.db.close()
})

describe('recording on the shop computer', () => {
  it('is off until it is switched on', async () => {
    expect(await isRecording(shop.db)).toBe(false)
    await setRecording(shop.db, true)
    expect(await isRecording(shop.db)).toBe(true)
  })

  it('saves every kind of change with its queue row, in order', async () => {
    const fabric = (await op('fabrics.create', {
      sku: 'W-1',
      name: 'صوف كحلي',
      typeName: 'صوف',
      purchaseCost: egp(150),
      sellPrice: egp(250),
      initialQty: m(20),
      lowStockQty: m(5),
      date: D
    })) as { id: number }
    const sup = (await op('suppliers.save', { name: 'مورد المحلة', phone: '0400000000', notes: '' })) as { id: number }
    await op('purchases.create', { supplierId: sup.id, date: D, lines: [{ fabricId: fabric.id, qty: m(30), unitCost: egp(170) }] })
    const sale = (await op('sales.create', { date: D, customerName: 'أحمد علي', customerPhone: '01000000001', lines: [{ fabricId: fabric.id, qty: m(5), unitPrice: egp(230) }] })) as { id: number }
    const sale2 = (await op('sales.create', { date: D, customerName: 'محمود', lines: [{ fabricId: fabric.id, qty: m(2), unitPrice: egp(240) }] })) as { id: number }
    await op('sales.reverse', { id: sale2.id, date: D, reason: 'مرتجع' })
    const order = (await op('tailoring.save', {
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
      lines: [{ fabricId: fabric.id, qty: m(3.2) }],
      deposit: egp(2000)
    })) as { id: number }
    await op('tailoring.status', { id: order.id, status: 'IN_PROGRESS', date: D })
    await op('tailoring.payment', { id: order.id, kind: 'PAYMENT', amount: egp(1000), date: D, note: '' })
    await op('tailoring.status', { id: order.id, status: 'COMPLETED', date: D })
    const cat = (await op('categories.save', { name: 'كهربا' })) as { id: number }
    const exp = (await op('expenses.create', { categoryId: cat.id, name: 'فاتورة نوفمبر', amount: egp(450), date: D })) as { id: number }
    await op('expenses.reverse', { id: exp.id, date: D, reason: 'اتسجلت غلط' })
    await op('customers.save', { name: 'عميل جديد', phone: '01111111111', notes: '' })
    await op('fabrics.adjust', { fabricId: fabric.id, countedQty: m(39), date: D, reason: 'جرد' })
    // no date in the input: the operation's own business day is used (not "today" on the cloud)
    await op('fabrics.update', { ...(await shop.inventory.get(fabric.id)), id: fabric.id, typeId: null, typeName: 'صوف', purchaseCost: egp(170), sellPrice: egp(260), stockQty: m(38), notes: '' })
    await op('types.save', { name: 'قطن' })
    await op('settings.set', { shop_name: 'المصطفى للأقمشة' })

    const q = await readQueue(shop, 'PENDING', 500)
    expect(q.map((o) => o.kind)).toEqual([
      'fabrics.create',
      'suppliers.save',
      'purchases.create',
      'sales.create',
      'sales.create',
      'sales.reverse',
      'tailoring.save',
      'tailoring.status',
      'tailoring.payment',
      'tailoring.status',
      'categories.save',
      'expenses.create',
      'expenses.reverse',
      'customers.save',
      'fabrics.adjust',
      'fabrics.update',
      'types.save',
      'settings.set'
    ])
    expect(q[0].allocations.map((a) => a[0])).toEqual(['fabric_types', 'fabrics', 'stock_movements', 'audit_log'])
    expect(q.every((o) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(o.recordedAt))).toBe(true)
    expect(new Set(q.map((o) => o.opId)).size).toBe(q.length)
    expect(sale.id).toBeGreaterThan(0)
  })

  it('saves nothing at all when an operation fails (no half operation, no queue row)', async () => {
    const before = await queueCounts(shop.db)
    const sales = await shop.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM dbo.sales')
    const fabrics = await shop.inventory.list({})
    const f = fabrics.find((x) => x.sku === 'W-1')!
    await expect(op('sales.create', { date: D, lines: [{ fabricId: f.id, qty: m(9999), unitPrice: egp(1) }] })).rejects.toThrow()
    expect(await queueCounts(shop.db)).toEqual(before)
    expect((await shop.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM dbo.sales'))!.n).toBe(sales!.n)
  })

  it('refuses an operation that would need two transactions', async () => {
    await expect(
      record({ kind: 'test', payload: null, businessDate: D, device: 'SHOP' }, async () => {
        await shop.db.tx((q) => insertRow(q, 'fabric_types', { name: 'نوع ١' }))
        await shop.db.tx((q) => insertRow(q, 'fabric_types', { name: 'نوع ٢' }))
      })
    ).rejects.toThrow('أكتر من معاملة')
    const r = await shop.db.query<{ name: string }>(`SELECT name FROM dbo.fabric_types WHERE name IN (N'نوع ١', N'نوع ٢')`)
    expect(r.map((x) => x.name)).toEqual(['نوع ١'])
    // clean up this artificial operation so the queue only holds real ones
    await shop.db.exec(`DELETE FROM dbo.sync_op_queue WHERE kind = 'test'`)
    await shop.db.exec(`DELETE FROM dbo.fabric_types WHERE name = N'نوع ١'`)
  })
})

describe('the cloud runs the same operations', () => {
  let queue: QueuedOp[]

  it('applies each operation once, in order', async () => {
    queue = await readQueue(shop, 'PENDING', 500)
    for (const o of queue) expect(await replayOp(cloudSvc, o), o.kind).toEqual({ status: 'applied' })
  })

  it('ends with exactly the same rows as the shop: ids, global ids, numbers, costs and times', async () => {
    const a = await snapshot(shop.db)
    const b = await snapshot(cloudSvc.db)
    for (const t of REPLICATED_TABLES) expect(b[t], t).toEqual(a[t])
    const inv = `SELECT invoice_no, revenue, cost FROM dbo.sales ORDER BY id`
    expect(await cloudSvc.db.query(inv)).toEqual(await shop.db.query(inv))
  })

  it('ignores an operation that arrives a second time', async () => {
    const sales = await cloudSvc.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM dbo.sales')
    for (const o of queue.slice(0, 5)) expect(await replayOp(cloudSvc, o)).toEqual({ status: 'duplicate' })
    expect((await cloudSvc.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM dbo.sales'))!.n).toBe(sales!.n)
    const applied = await cloudSvc.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM dbo.sync_applied_ops')
    expect(applied!.n).toBe(queue.length)
  })

  it('keeps the protections and the balances valid in the cloud', async () => {
    const h = await cloudSvc.health.check(false)
    expect(h.issues).toEqual([])
    await expect(cloudSvc.db.exec('UPDATE dbo.stock_movements SET note = N\'x\'')).rejects.toThrow()
  })

  it('stops with a clear reason when the cloud would create different rows', async () => {
    const f = (await shop.inventory.list({})).find((x) => x.sku === 'W-1')!
    await op('sales.create', { date: D, lines: [{ fabricId: f.id, qty: m(1), unitPrice: egp(250) }] })
    const [last] = (await readQueue(shop, 'PENDING', 500)).slice(-1)
    const broken: QueuedOp = { ...last, allocations: last.allocations.slice(0, 1) }
    await expect(replayOp(cloudSvc, broken)).rejects.toThrow('مختلفة عن المحل')
    // nothing of it was saved, so the real one still applies cleanly
    expect(await replayOp(cloudSvc, last)).toEqual({ status: 'applied' })
  })

  it('records a business-rule failure as an error without saving anything', async () => {
    // the cloud sold the fabric meanwhile (e.g. from the home computer): the shop's sale no longer fits
    const f = (await shop.inventory.list({})).find((x) => x.sku === 'OLD-1')!
    await op('sales.create', { date: D, lines: [{ fabricId: f.id, qty: m(30), unitPrice: egp(140) }] })
    const [last] = (await readQueue(shop, 'PENDING', 500)).slice(-1)
    await cloudSvc.sales.create({ date: D, lines: [{ fabricId: f.id, qty: m(10), unitPrice: egp(140) }] })
    const before = await cloudSvc.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM dbo.sync_applied_ops')
    await expect(replayOp(cloudSvc, last)).rejects.toThrow('الكمية غير كافية')
    expect(await cloudSvc.db.one('SELECT COUNT(*) AS n FROM dbo.sync_applied_ops')).toEqual(before)
  })
})
