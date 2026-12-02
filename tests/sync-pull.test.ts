/**
 * Phase 2c: what changes in the cloud (home computer at night, later the website) comes back to the shop;
 * the shop's own changes always go first; rows of an operation in conflict stay as the shop has them; the
 * shop's balances always equal its stock ledger.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CloudDatabase, UPLOAD_CONFIRM_WORD } from '../src/main/cloud/clouddb'
import { CLOUD_ID_BASE, REPLICATED_TABLES } from '../src/main/db/schema'
import type { DbConfig } from '../src/main/db/sqlserver'
import { createServices, type Services } from '../src/main/services'
import { SyncEngine } from '../src/main/sync/engine'
import { recordOp, type OpKind } from '../src/main/sync/ops'
import { pullChanges } from '../src/main/sync/pull'
import { queueCounts } from '../src/main/sync/queue'
import { TEST_CFG, egp, m } from './helpers'
import { dropDb, hostedConfig, makeHostedDb, snapshot } from './hosted'

const SHOP: DbConfig = { ...TEST_CFG, database: 'AlmostafaPullShop' }
const CLOUD = hostedConfig('AlmostafaPullCloud', 'almostafa_pull_test')
const OFFLINE: DbConfig = { ...CLOUD, auth: { user: CLOUD.auth!.user, password: 'wrong-password' } }
const D = '2026-12-02'
const BACKUP = () => ({ dir: '/tmp/almostafa-test-backups', keepAuto: 5, mirrorDir: null })

let shop: Services
let cloud: Services
let online = true
let engine: SyncEngine
let linen: number
let wool: number

const op = (kind: OpKind, payload: unknown) => recordOp(shop, kind, payload, 'SHOP', '0.1.0') as Promise<{ id: number; invoice_no?: string }>

async function expectSame(except: string[] = []): Promise<void> {
  const a = await snapshot(shop.db)
  const b = await snapshot(cloud.db)
  for (const t of REPLICATED_TABLES) if (!except.includes(t)) expect(a[t], t).toEqual(b[t])
}

beforeAll(async () => {
  await dropDb(SHOP.database)
  shop = await createServices(SHOP, BACKUP)
  linen = (await shop.inventory.create({ sku: 'L-1', name: 'كتان', typeName: 'كتان', purchaseCost: egp(80), sellPrice: egp(140), initialQty: m(40), date: '2026-11-20' })).id
  wool = (await shop.inventory.create({ sku: 'W-1', name: 'صوف', typeName: 'صوف', purchaseCost: egp(150), sellPrice: egp(250), initialQty: m(25), date: '2026-11-20' })).id
  await makeHostedDb(CLOUD)
  const c = await CloudDatabase.open(CLOUD)
  expect((await c.uploadFrom(shop.db, 'AlmostafaStore', UPLOAD_CONFIRM_WORD)).equal).toBe(true)
  await c.close()
  cloud = await createServices(CLOUD, BACKUP)
  engine = new SyncEngine(() => shop, () => (online ? CLOUD : OFFLINE), '0.1.0')
  await engine.start('AlmostafaStore')
}, 120_000)

afterAll(async () => {
  await engine?.close()
  await cloud?.db.close()
  await shop?.db.close()
})

describe('changes made in the cloud reach the shop', () => {
  it('brings the home computer\'s night work to the shop in the morning, identical', async () => {
    // at home, directly on the cloud
    const cust = await cloud.inventory.saveCustomer({ name: 'عميل من البيت', phone: '01099999999', notes: '' })
    const sale = await cloud.sales.create({ date: D, customerId: cust.id, lines: [{ fabricId: linen, qty: m(4), unitPrice: egp(150) }] })
    await cloud.purchases.create({ date: D, lines: [{ fabricId: wool, qty: m(10), unitCost: egp(160) }] })
    const f = await cloud.inventory.get(wool)
    await cloud.inventory.update({ ...f, id: wool, typeId: null, typeName: 'صوف', purchaseCost: egp(160), sellPrice: egp(275), stockQty: f.stock_qty, notes: 'سعر جديد' } as never)
    await cloud.tailoring.save({
      customerName: 'طلب من البيت',
      description: 'بدلة',
      fabricSource: 'STORE',
      suitPrice: egp(5000),
      tailorFee: egp(1200),
      extraCosts: 0,
      orderDate: D,
      measurements: '',
      lines: [{ fabricId: wool, qty: m(3) }],
      deposit: egp(1000)
    } as never)
    expect(sale.invoice_no).toBe('SH-000001')

    // the shop opens in the morning
    const r = await engine.sendNow()
    expect(r.pulled?.waitingForQueue).toBe(false)
    expect(r.pulled!.rows).toBeGreaterThan(5)
    await expectSame()
    const local = await shop.sales.get(sale.id)
    expect(local.invoice_no).toBe('SH-000001')
    expect(local.customer_name).toBe('عميل من البيت')
    expect((await shop.inventory.get(wool)).default_sell_price).toBe(egp(275))
    expect((await shop.health.check(false)).issues).toEqual([])
  })

  it('keeps giving the shop its own numbers after rows with cloud ids arrived', async () => {
    const s = await op('sales.create', { date: D, lines: [{ fabricId: linen, qty: m(1), unitPrice: egp(150) }] })
    expect(s.id).toBeLessThan(CLOUD_ID_BASE)
    expect(s.invoice_no).toMatch(/^S-0000\d\d$/)
    const c = await shop.inventory.saveCustomer({ name: 'زبون المحل', phone: '01000000002', notes: '' })
    expect(c.id).toBeLessThan(CLOUD_ID_BASE)
    await engine.sendNow()
    // the customer was saved outside an operation in this test, so leave the customers table out
    await expectSame(['customers'])
  })

  it('sends the shop\'s changes first and never pulls over them', async () => {
    online = false
    await op('sales.create', { date: D, lines: [{ fabricId: wool, qty: m(2), unitPrice: egp(270) }] })
    await cloud.inventory.saveSupplier({ name: 'مورد جديد', phone: '', notes: '' })
    expect(await pullChanges(shop, cloud)).toMatchObject({ waitingForQueue: true, rows: 0 })
    online = true
    await new Promise((r) => setTimeout(r, 10))
    const r = await engine.sendNow()
    expect(r.sent).toBe(1)
    expect(r.pulled?.waitingForQueue).toBe(false)
    expect((await shop.inventory.suppliers(true)).map((s) => s.name)).toContain('مورد جديد')
    expect((await queueCounts(shop.db)).pending).toBe(0)
  })

  it('removes in the shop what was deleted in the cloud', async () => {
    const f = await cloud.inventory.create({ sku: 'TMP-1', name: 'قماش اتضاف بالغلط', purchaseCost: egp(10), initialQty: m(5), date: D } as never)
    await engine.sendNow()
    expect((await shop.inventory.list({})).some((x) => x.id === f.id)).toBe(true)
    await cloud.inventory.remove(f.id)
    const r = await engine.sendNow()
    expect(r.pulled!.deleted).toBeGreaterThan(0)
    expect((await shop.inventory.list({})).some((x) => x.id === f.id)).toBe(false)
    expect((await shop.health.check(false)).issues).toEqual([])
  })
})

describe('a shop sale after the cloud sold the same fabric', () => {
  it('is recorded on both sides; both show the same balance below zero', async () => {
    const f = await cloud.inventory.get(linen)
    await cloud.sales.create({ date: D, lines: [{ fabricId: linen, qty: f.stock_qty - f.reserved_qty - m(1), unitPrice: egp(150) }] })
    online = false
    const big = await op('sales.create', { date: D, customerName: 'زبون المحل', lines: [{ fabricId: linen, qty: m(3), unitPrice: egp(150) }] })
    online = true
    const r = await engine.sendNow()
    expect(r).toMatchObject({ sent: 1, notices: 1, conflicts: 0 })
    expect((await shop.sales.get(big.id)).revenue).toBe(egp(450))
    expect((await shop.inventory.get(linen)).stock_qty).toBe(-m(2))
    await expectSame(['customers'])
    expect((await shop.health.check(false)).issues).toEqual([])
  })
})

describe('an operation in conflict', () => {
  it('stays in the shop as it was until the owner decides', async () => {
    const order = await op('tailoring.save', {
      customerName: 'محمد',
      description: 'بدلة',
      fabricSource: 'STORE',
      suitPrice: egp(3000),
      tailorFee: egp(1000),
      extraCosts: 0,
      orderDate: D,
      measurements: '',
      lines: [{ fabricId: wool, qty: m(2) }],
      deposit: 0
    })
    await engine.sendNow()
    await cloud.tailoring.cancel({ id: order.id, date: D, reason: 'العميل لغى', fabricAction: 'RETURN', sunkCost: 0, refundDeposit: false } as never)
    online = false
    const paid = await op('tailoring.payment', { id: order.id, kind: 'PAYMENT', amount: egp(500), date: D, note: '' })
    online = true
    const r = await engine.sendNow()
    expect(r.conflicts).toBe(1)
    expect(r.pulled?.waitingForQueue).toBe(false)
    expect(r.pulled!.kept).toBeGreaterThan(0)
    // the order (owned by the conflicting payment) keeps the shop's state, with its payment
    const local = await shop.tailoring.get(order.id)
    expect(local.status).toBe('PENDING')
    expect(local.paid).toBe(egp(500))
    void paid
    expect((await shop.health.check(false)).issues).toEqual([])
  })
})
