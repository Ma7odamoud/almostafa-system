/**
 * Phase 2b: the shop sends its queue to the cloud in order, each operation once, keeps working with no
 * internet, and turns cloud refusals into conflicts without stopping the rest. Documents made in the cloud
 * are numbered SH-000001 and never take a shop id.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CloudDatabase, UPLOAD_CONFIRM_WORD } from '../src/main/cloud/clouddb'
import { CLOUD_ID_BASE, REPLICATED_TABLES } from '../src/main/db/schema'
import type { DbConfig } from '../src/main/db/sqlserver'
import { createServices, type Services } from '../src/main/services'
import { SyncEngine } from '../src/main/sync/engine'
import { readQueue, recordOp, replayOp, type OpKind } from '../src/main/sync/ops'
import { pushQueue, referencedKeys } from '../src/main/sync/push'
import { queueCounts } from '../src/main/sync/queue'
import { TEST_CFG, egp, m } from './helpers'
import { dropDb, hostedConfig, makeHostedDb, snapshot } from './hosted'

const SHOP: DbConfig = { ...TEST_CFG, database: 'AlmostafaPushShop' }
const CLOUD = hostedConfig('AlmostafaPushCloud', 'almostafa_push_test')
const OFFLINE: DbConfig = { ...CLOUD, auth: { user: CLOUD.auth!.user, password: 'wrong-password' } }
const D = '2026-12-02'
const BACKUP = () => ({ dir: '/tmp/almostafa-test-backups', keepAuto: 5, mirrorDir: null })

let shop: Services
let cloud: Services
let online = true
let engine: SyncEngine
let fabricId: number

const op = (kind: OpKind, payload: unknown) =>
  recordOp(shop, kind, payload, 'SHOP', '0.1.0') as Promise<{ id: number; invoice_no?: string; order_no?: string }>

async function upload(): Promise<void> {
  const c = await CloudDatabase.open(CLOUD)
  const r = await c.uploadFrom(shop.db, 'AlmostafaStore', UPLOAD_CONFIRM_WORD)
  await c.close()
  expect(r.equal).toBe(true)
}

beforeAll(async () => {
  await dropDb(SHOP.database)
  shop = await createServices(SHOP, BACKUP)
  const f = await shop.inventory.create({ sku: 'L-1', name: 'كتان أبيض', typeName: 'كتان', purchaseCost: egp(80), sellPrice: egp(140), initialQty: m(40), date: '2026-11-20' })
  fabricId = f.id
  await shop.sales.create({ date: '2026-11-21', customerName: 'زبون قديم', lines: [{ fabricId, qty: m(3), unitPrice: egp(140) }] })
  await makeHostedDb(CLOUD)
  cloud = await createServices(CLOUD, BACKUP)
  engine = new SyncEngine(() => shop, () => (online ? CLOUD : OFFLINE), '0.1.0')
}, 120_000)

afterAll(async () => {
  await engine?.close()
  await cloud?.db.close()
  await shop?.db.close()
})

describe('starting the sync', () => {
  it('refuses while the cloud is not an exact copy of the shop', async () => {
    await expect(engine.start('AlmostafaStore')).rejects.toThrow('ارفع نسخة كاملة')
    expect((await engine.status()).recording).toBe(false)
  })

  it('starts once the cloud matches, with an empty queue', async () => {
    await upload()
    const st = await engine.start('AlmostafaStore')
    expect(st.recording).toBe(true)
    expect(st.pending + st.sent + st.conflict).toBe(0)
  })
})

describe('sending the queue', () => {
  it('keeps every change in the queue while there is no internet, and the shop keeps working', async () => {
    online = false
    await op('sales.create', { date: D, customerName: 'أحمد', lines: [{ fabricId, qty: m(2), unitPrice: egp(150) }] })
    await op('purchases.create', { date: D, lines: [{ fabricId, qty: m(10), unitCost: egp(90) }] })
    const cat = (await shop.expenses.categories(false))[0]
    await op('expenses.create', { categoryId: cat.id, name: 'نور', amount: egp(300), date: D })
    await expect(engine.sendNow()).rejects.toThrow()
    const st = await engine.status()
    expect(st.pending).toBe(3)
    expect(st.lastError).toBeTruthy()
    expect(st.lastError).not.toContain('wrong-password')
  })

  it('sends everything in order once the internet is back, and the cloud matches the shop', async () => {
    online = true
    await new Promise((r) => setTimeout(r, 10))
    const r = await engine.sendNow()
    expect(r).toMatchObject({ sent: 3, conflicts: 0, waiting: 0, stoppedReason: null })
    expect((await engine.status()).pending).toBe(0)
    const a = await snapshot(shop.db)
    const b = await snapshot(cloud.db)
    for (const t of REPLICATED_TABLES) expect(b[t], t).toEqual(a[t])
    const dev = await cloud.db.one<{ seen: string | null }>(`SELECT CONVERT(VARCHAR(19), last_seen_at, 120) AS seen FROM dbo.sync_devices WHERE device = 'SHOP'`)
    expect(dev?.seen).toBeTruthy()
  })

  it('never applies an operation twice, even when the answer was lost on the way back', async () => {
    const sale = await op('sales.create', { date: D, lines: [{ fabricId, qty: m(1), unitPrice: egp(150) }] })
    const [last] = await readQueue(shop, 'PENDING')
    await replayOp(cloud, last) // it reached the cloud, but the shop never heard back
    const r = await engine.sendNow()
    expect(r).toMatchObject({ sent: 0, duplicates: 1 })
    const n = await cloud.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM dbo.sales WHERE id = @id', { id: sale.id })
    expect(n?.n).toBe(1)
  })

  it('stops sending when the cloud runs a newer program, and keeps the operations', async () => {
    await cloud.db.exec(`INSERT INTO dbo.schema_migrations(version, name) VALUES (999, N'newer')`)
    await op('customers.save', { name: 'عميل', phone: '01200000000', notes: '' })
    const r = await pushQueue(shop, cloud)
    expect(r.stoppedReason).toContain('حدّث البرنامج')
    expect((await queueCounts(shop.db)).pending).toBe(1)
    await cloud.db.exec(`DELETE FROM dbo.schema_migrations WHERE version = 999`)
    expect(await pushQueue(shop, cloud)).toMatchObject({ sent: 1, stoppedReason: null })
  })
})

describe('documents made in the cloud', () => {
  it('get ids in the cloud range and numbers with H, so they never clash with the shop', async () => {
    const s = await cloud.sales.create({ date: D, customerName: 'من البيت', lines: [{ fabricId, qty: m(1), unitPrice: egp(150) }] })
    expect(s.id).toBe(CLOUD_ID_BASE)
    expect(s.invoice_no).toBe('SH-000001')
    const e = await cloud.expenses.create({ categoryId: (await cloud.expenses.categories(false))[0].id, name: 'من البيت', amount: egp(10), date: D })
    expect(e.expense_no).toBe('EH-000001')
    // the shop keeps its own series
    const shopSale = await op('sales.create', { date: D, lines: [{ fabricId, qty: m(1), unitPrice: egp(150) }] })
    expect(shopSale.id).toBeLessThan(CLOUD_ID_BASE)
    expect(shopSale.invoice_no).toMatch(/^S-0000\d\d$/)
    expect(await engine.sendNow()).toMatchObject({ sent: 1, conflicts: 0 })
  })
})

describe('conflicts', () => {
  it('records a shop sale even when the cloud sold the fabric meanwhile, and lists it for review', async () => {
    // the cloud sold almost all of the fabric (home computer), the shop did not know yet
    const f = await cloud.inventory.get(fabricId)
    await cloud.sales.create({ date: D, lines: [{ fabricId, qty: f.stock_qty - f.reserved_qty - m(1), unitPrice: egp(150) }] })
    online = false
    await op('sales.create', { date: D, customerName: 'زبون المحل', lines: [{ fabricId, qty: m(5), unitPrice: egp(150) }] })
    online = true
    const r = await pushQueue(shop, cloud)
    expect(r).toMatchObject({ sent: 1, conflicts: 0, notices: 1, stoppedReason: null })
    expect((await cloud.inventory.get(fabricId)).stock_qty).toBe(-m(4))
    const c = await cloud.db.query<{ kind: string; reason: string }>(`SELECT kind, reason FROM dbo.sync_conflicts WHERE resolved_at IS NULL`)
    expect(c).toHaveLength(1)
    expect(c[0].reason).toContain('الرصيد بقى -4.00')
    expect((await cloud.health.check(false)).issues).toEqual([])
    // the program itself still refuses to sell what is not there
    await expect(cloud.sales.create({ date: D, lines: [{ fabricId, qty: m(1), unitPrice: egp(150) }] })).rejects.toThrow('الكمية غير كافية')
  })

  it('records a refused operation as a conflict, holds what depends on it, and sends the rest', async () => {
    const order = (await op('tailoring.save', {
      customerName: 'محمد',
      description: 'بدلة',
      fabricSource: 'CUSTOMER',
      suitPrice: egp(3000),
      tailorFee: egp(1000),
      extraCosts: 0,
      orderDate: D,
      measurements: '',
      lines: [],
      deposit: 0
    })) as { id: number }
    expect(await pushQueue(shop, cloud)).toMatchObject({ sent: 1 })
    // at home the order was cancelled; the shop, offline, takes two payments on it and pays a bill
    await cloud.tailoring.cancel({ id: order.id, date: D, reason: 'العميل لغى', fabricAction: 'RETURN', sunkCost: 0, refundDeposit: false } as never)
    online = false
    await op('tailoring.payment', { id: order.id, kind: 'PAYMENT', amount: egp(500), date: D, note: '' })
    await op('tailoring.payment', { id: order.id, kind: 'PAYMENT', amount: egp(500), date: D, note: '' }) // same order: waits
    const cat = (await shop.expenses.categories(false))[0]
    await op('expenses.create', { categoryId: cat.id, name: 'مواصلات', amount: egp(50), date: D }) // independent
    online = true
    const r = await pushQueue(shop, cloud)
    expect(r).toMatchObject({ sent: 1, conflicts: 1, waiting: 1, stoppedReason: null })
    const c = await cloud.db.query<{ kind: string; reason: string }>(
      `SELECT kind, reason FROM dbo.sync_conflicts WHERE resolved_at IS NULL AND kind = 'tailoring.payment'`
    )
    expect(c).toHaveLength(1)
    expect(c[0].reason).toContain('الطلب ملغي')
    expect(await queueCounts(shop.db)).toMatchObject({ conflict: 1, pending: 1 })
    // sending again does not duplicate the conflict, and the dependent operation keeps waiting
    expect(await pushQueue(shop, cloud)).toMatchObject({ sent: 0, conflicts: 0, waiting: 1 })
    expect((await cloud.db.query(`SELECT 1 AS x FROM dbo.sync_conflicts`)).length).toBe(2)
  })

  it('knows which rows an operation points to', () => {
    expect(referencedKeys({ kind: 'sales.reverse', payload: { id: 7, date: D } })).toEqual(['sales:7'])
    expect(referencedKeys({ kind: 'fabrics.remove', payload: 3 })).toEqual(['fabrics:3'])
    expect(referencedKeys({ kind: 'sales.create', payload: { lines: [{ fabricId: 2 }], customerId: 4 } })).toEqual(['customers:4', 'fabrics:2'])
  })
})

describe('a full upload while syncing', () => {
  it('replaces the cloud with the shop and starts the queue again', async () => {
    await upload()
    await engine.resetQueue()
    expect(await queueCounts(shop.db)).toEqual({ pending: 0, conflict: 0, sent: 0 })
    // cloud-made rows are gone (they were never in the shop), and new cloud rows still use the cloud range
    const s = await cloud.sales.create({ date: D, lines: [{ fabricId, qty: m(1), unitPrice: egp(150) }] })
    expect(s.id).toBeGreaterThanOrEqual(CLOUD_ID_BASE)
  })
})
