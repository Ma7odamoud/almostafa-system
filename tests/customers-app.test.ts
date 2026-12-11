/**
 * The customers app (mobile and desktop) writes customers, orders and payments into the cloud inbox; the
 * shop computer's sync records them with the system's own code (fabric reserved like a system order),
 * sends them up, and writes the result back for the app. Also: the "Complete" button (complete + pay).
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CloudDatabase, UPLOAD_CONFIRM_WORD } from '../src/main/cloud/clouddb'
import type { DbConfig } from '../src/main/db/sqlserver'
import { createServices, type Services } from '../src/main/services'
import { SyncEngine } from '../src/main/sync/engine'
import { recordOp } from '../src/main/sync/ops'
import { TEST_CFG, egp, m } from './helpers'
import { dropDb, hostedConfig, makeHostedDb, snapshot } from './hosted'

const SHOP: DbConfig = { ...TEST_CFG, database: 'AlmostafaAppShop' }
const CLOUD = hostedConfig('AlmostafaAppCloud', 'almostafa_app_test')
const BACKUP = () => ({ dir: '/tmp/almostafa-test-backups', keepAuto: 5, mirrorDir: null })

let shop: Services
let cloud: Services
let engine: SyncEngine
let wool: number
let linen: number

/** What the app does: one INSERT into the inbox (sent again safely if the answer got lost). */
async function send(kind: string, payload: unknown, msgId = randomUUID()): Promise<string> {
  await cloud.db.exec(
    `IF NOT EXISTS (SELECT 1 FROM dbo.app_inbox WHERE msg_id = @id)
       INSERT INTO dbo.app_inbox(msg_id, device, kind, payload) VALUES (@id, N'موبايل', @k, @p)`,
    { id: msgId, k: kind, p: JSON.stringify(payload) }
  )
  return msgId
}

async function answer(msgId: string) {
  const r = await cloud.db.one<{ state: string; result: string | null; error: string | null }>('SELECT state, result, error FROM dbo.app_inbox WHERE msg_id = @id', { id: msgId })
  return { state: r!.state, error: r!.error, result: r!.result ? JSON.parse(r!.result) : null }
}

const customer = {
  appId: 1733000000000123,
  name: 'محمود حسن',
  phone: '01001234567',
  notes: 'عميل قديم',
  measurements: { chest: '104', shoulder: '46', waist: '92', trouserLen: '104', bogus: 'x' },
  jacketNotes: 'كتف مايل شمال',
  trouserNotes: '',
  jacketTailor: 'عم سيد',
  trouserTailor: '',
  shirtTailor: ''
}

beforeAll(async () => {
  await dropDb(SHOP.database)
  shop = await createServices(SHOP, BACKUP)
  wool = (await shop.inventory.create({ sku: 'W-1', name: 'صوف إنجليزي', purchaseCost: egp(200), sellPrice: egp(350), initialQty: m(10), date: '2026-11-20' })).id
  linen = (await shop.inventory.create({ sku: 'L-1', name: 'كتان أبيض', purchaseCost: egp(80), sellPrice: egp(140), initialQty: m(5), date: '2026-11-20' })).id
  await makeHostedDb(CLOUD)
  cloud = await createServices(CLOUD, BACKUP)
  const c = await CloudDatabase.open(CLOUD)
  expect((await c.uploadFrom(shop.db, 'AlmostafaStore', UPLOAD_CONFIRM_WORD)).equal).toBe(true)
  await c.close()
  engine = new SyncEngine(() => shop, () => CLOUD, '0.1.0')
  await engine.start('AlmostafaStore')
}, 180_000)

afterAll(async () => {
  await engine?.close()
  await cloud?.db.close()
  await shop?.db.close()
})

describe('what the app reads', () => {
  it('sees every fabric with its code, price, available meters, and stock value for sales', async () => {
    const rows = await cloud.db.query<Record<string, unknown>>('SELECT * FROM dbo.v_app_fabrics ORDER BY sku')
    expect(rows.map((r) => [r.sku, r.name, r.sell_price, r.available_cm, r.avg_cost])).toEqual([
      ['L-1', 'كتان أبيض', egp(140), m(5), egp(80)],
      ['W-1', 'صوف إنجليزي', egp(350), m(10), egp(200)]
    ])
    expect(Object.keys(rows[0])).not.toContain('last_purchase_cost')
    expect(Object.keys(rows[0])).toContain('stock_value')
  })
})

describe('customers both ways', () => {
  it('a customer added in the app appears in the system with the measurements', async () => {
    const id = await send('customer.save', customer)
    const r = await engine.sendNow()
    expect(r.inbox).toEqual({ done: 1, rejected: 0 })
    const a = await answer(id)
    expect(a.state).toBe('DONE')
    const c = await shop.customers.get(a.result.customerId)
    expect(c).toMatchObject({ name: 'محمود حسن', phone: '01001234567', app_id: customer.appId, jacket_notes: 'كتف مايل شمال', jacket_tailor: 'عم سيد' })
    expect(JSON.parse(c.measurements!)).toEqual({ chest: '104', shoulder: '46', waist: '92', trouserLen: '104' })
    expect(a.result.uid).toMatch(/^[0-9a-f-]{36}$/)
    // and it reached the cloud the normal way
    expect((await cloud.customers.get(a.result.customerId)).app_id).toBe(customer.appId)
  })

  it('editing it in the app updates the same customer (no duplicate)', async () => {
    const id = await send('customer.save', { ...customer, phone: '01112223334', measurements: { ...customer.measurements, chest: '106' } })
    await engine.sendNow()
    const a = await answer(id)
    const all = await shop.customers.list({ search: 'محمود' })
    expect(all.total).toBe(1)
    expect(all.rows[0].phone).toBe('01112223334')
    expect(JSON.parse(all.rows[0].measurements!).chest).toBe('106')
    expect(a.result.customerId).toBe(all.rows[0].id)
  })

  it('a customer added in the system is in the cloud for the app to read', async () => {
    await recordOp(shop, 'customers.save', { name: 'كريم', phone: '01223334445', measurements: { neck: '41' } }, 'SHOP', '0.1.0')
    await engine.sendNow()
    const r = await cloud.db.one<{ name: string; measurements: string }>(`SELECT name, measurements FROM dbo.customers WHERE phone = '01223334445'`)
    expect(r).toEqual({ name: 'كريم', measurements: '{"neck":"41"}' })
  })

  it('an older screen saving only the name keeps the measurements', async () => {
    const c = (await shop.customers.list({ search: 'كريم' })).rows[0]
    await recordOp(shop, 'customers.save', { id: c.id, name: 'كريم علي', phone: c.phone, notes: null }, 'SHOP', '0.1.0')
    expect((await shop.customers.get(c.id)).measurements).toBe('{"neck":"41"}')
  })
})

describe('an order from the app with several items', () => {
  let orderMsg: string
  let orderId: number

  it('becomes ONE tailoring order with its items, and reserves the fabric like a system order', async () => {
    orderMsg = await send('order.create', {
      customer: { ...customer, phone: '01112223334' },
      orderDate: '2026-12-02',
      dueDate: '2026-12-15',
      deposit: 500,
      notes: 'زيارة أولى',
      items: [
        { itemType: 'بدلة', fabricSource: 'STORE', fabricId: wool, meters: 3.5, price: 2500, tailorFee: 600, notes: 'زرارين' },
        { itemType: 'بدلة', fabricSource: 'STORE', fabricId: linen, meters: '3', price: 1800, tailorFee: 500 },
        { itemType: 'جلابية', fabricSource: 'CUSTOMER', fabricName: 'صوف العميل', meters: 4, price: 700, tailorFee: 300 }
      ]
    })
    const r = await engine.sendNow()
    expect(r.inbox).toEqual({ done: 1, rejected: 0 })
    const a = await answer(orderMsg)
    expect(a.state).toBe('DONE')
    orderId = a.result.orderId
    expect(a.result.orderNo).toMatch(/^T-\d{6}$/)
    expect(a.result.remaining).toBe(5000 - 500)

    const o = await shop.tailoring.get(orderId)
    expect(o).toMatchObject({ status: 'PENDING', suit_price: egp(5000), tailor_fee: egp(1400), paid: egp(500), fabric_source: 'STORE', description: 'بدلة + جلابية', due_date: '2026-12-15' })
    expect(o.measurements).toContain('الصدر: 104')
    expect(o.items!.map((i) => [i.item_type, i.fabric_name, i.qty, i.price, i.tailor_fee, i.line_state])).toEqual([
      ['بدلة', 'صوف إنجليزي', m(3.5), egp(2500), egp(600), 'RESERVED'],
      ['بدلة', 'كتان أبيض', m(3), egp(1800), egp(500), 'RESERVED'],
      ['جلابية', 'صوف العميل', m(4), egp(700), egp(300), null]
    ])
    const f = await shop.db.query<{ id: number; reserved_qty: number }>('SELECT id, reserved_qty FROM dbo.fabrics ORDER BY id')
    expect(f).toEqual([{ id: wool, reserved_qty: m(3.5) }, { id: linen, reserved_qty: m(3) }])
    // it shows in the tailoring orders page
    const list = await shop.tailoring.list({ status: 'OPEN' })
    expect(list.rows.map((x) => x.id)).toContain(orderId)
    // the app sees less available fabric
    const av = await cloud.db.one<{ a: number }>('SELECT available_cm AS a FROM dbo.v_app_fabrics WHERE id = @id', { id: wool })
    expect(av!.a).toBe(m(6.5))
  })

  it('the same message twice is recorded once', async () => {
    await cloud.db.exec(`UPDATE dbo.app_inbox SET state = 'NEW' WHERE msg_id = @id`, { id: orderMsg })
    await engine.sendNow()
    expect((await answer(orderMsg)).result.orderId).toBe(orderId)
    const n = await shop.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM dbo.tailoring_orders')
    expect(n!.n).toBe(1)
  })

  it('a payment from the app is added to the order (once)', async () => {
    const p = await send('order.payment', { orderMsgId: orderMsg, amount: 1000, date: '2026-12-03' })
    await engine.sendNow()
    await cloud.db.exec(`UPDATE dbo.app_inbox SET state = 'NEW' WHERE msg_id = @id`, { id: p })
    await engine.sendNow()
    expect((await answer(p)).result.remaining).toBe(3500)
    expect((await shop.tailoring.get(orderId)).paid).toBe(egp(1500))
  })

  it('an order needing more fabric than available is refused, with the reason for the app', async () => {
    const id = await send('order.create', {
      customer,
      items: [{ itemType: 'بدلة', fabricSource: 'STORE', fabricId: linen, meters: 5, price: 2000, tailorFee: 0 }]
    })
    const r = await engine.sendNow()
    expect(r.inbox).toEqual({ done: 0, rejected: 1 })
    const a = await answer(id)
    expect(a.state).toBe('REJECTED')
    expect(a.error).toContain('كتان أبيض')
  })

  it('the shop and the cloud hold the very same rows', async () => {
    await engine.sendNow()
    expect(await snapshot(cloud.db)).toEqual(await snapshot(shop.db))
  })

  it('"Complete" makes it completed and fully paid in one step, profit recorded', async () => {
    await recordOp(shop, 'tailoring.complete', { id: orderId, date: '2026-12-10' }, 'SHOP', '0.1.0')
    const o = await shop.tailoring.get(orderId)
    expect(o.status).toBe('COMPLETED')
    expect(o.remaining).toBe(0)
    expect(o.paid).toBe(egp(5000))
    expect(o.entries!.map((e) => e.kind)).toEqual(['RECOGNITION'])
    expect(o.entries![0].profit).toBe(egp(5000) - o.fabric_cost - egp(1400))
    expect(o.payments!.at(-1)).toMatchObject({ kind: 'PAYMENT', amount: egp(3500), business_date: '2026-12-10' })
    await expect(shop.tailoring.completeAndPay({ id: orderId, date: '2026-12-10' })).rejects.toThrow('مدفوع بالكامل')
    await engine.sendNow()
    const v = await cloud.db.one<{ status: string; remaining: number }>('SELECT status, remaining FROM dbo.v_app_orders WHERE id = @id', { id: orderId })
    expect(v).toEqual({ status: 'COMPLETED', remaining: 0 })
    expect(await snapshot(cloud.db)).toEqual(await snapshot(shop.db))
  })
})

describe('deleting customers (duplicates)', () => {
  const openAppId = 1733000000000888
  let openCustId: number

  it('several customers go at once from the shop and the cloud; one with an open/unpaid order stays', async () => {
    const a = (await recordOp(shop, 'customers.save', { name: 'مكرر ١', phone: '01550000001' }, 'SHOP', '0.1.0')) as { id: number }
    const b = (await recordOp(shop, 'customers.save', { name: 'مكرر ٢', phone: '01550000001' }, 'SHOP', '0.1.0')) as { id: number }
    openCustId = ((await recordOp(shop, 'customers.save', { name: 'عميل طلب شغال', phone: '01550000009', appId: openAppId }, 'SHOP', '0.1.0')) as { id: number }).id
    await recordOp(
      shop,
      'tailoring.save',
      { customerId: openCustId, orderDate: '2026-12-10', fabricSource: 'CUSTOMER', suitPrice: egp(2000), tailorFee: egp(400), deposit: egp(500) },
      'SHOP',
      '0.1.0'
    )
    await engine.sendNow()
    const r = (await recordOp(shop, 'customers.remove', { ids: [a.id, b.id, openCustId] }, 'SHOP', '0.1.0')) as { deleted: number[]; kept: { id: number; reason: string }[] }
    expect(r.deleted.sort()).toEqual([a.id, b.id].sort())
    expect(r.kept).toHaveLength(1)
    expect(r.kept[0]).toMatchObject({ id: openCustId })
    expect(r.kept[0].reason).toContain('طلب تفصيل')
    await engine.sendNow()
    expect(await cloud.db.one('SELECT id FROM dbo.customers WHERE id IN (@a, @b)', { a: a.id, b: b.id })).toBeFalsy()
    // the app reads deleted customers from the cloud's deleted list
    const gone = await cloud.db.query<{ row_id: number }>(`SELECT row_id FROM dbo.sync_deletes WHERE tbl = 'customers'`)
    expect(gone.map((g) => Number(g.row_id))).toEqual(expect.arrayContaining([a.id, b.id]))
    expect(await snapshot(cloud.db)).toEqual(await snapshot(shop.db))
  })

  it('a customer deleted in the app goes from the system; one with an open/unpaid order is refused with the reason', async () => {
    const appId = 1733000000000999
    const saveId = await send('customer.save', { ...customer, appId, name: 'من الموبايل', phone: '01660000001' })
    await engine.sendNow()
    const sysId = (await answer(saveId)).result.customerId
    expect(sysId).toBeGreaterThan(0)
    const del = await send('customer.delete', { appId, sysId })
    await engine.sendNow()
    const a1 = await answer(del)
    expect(a1.state).toBe('DONE')
    expect(a1.result.deleted).toBe(true)
    expect(await shop.db.one('SELECT id FROM dbo.customers WHERE app_id = @a', { a: appId })).toBeFalsy()
    // sent again: nothing left to delete, still fine
    const again = await send('customer.delete', { appId })
    await engine.sendNow()
    expect((await answer(again)).state).toBe('DONE')

    const del2 = await send('customer.delete', { appId: openAppId })
    await engine.sendNow()
    const a2 = await answer(del2)
    expect(a2.state).toBe('REJECTED')
    expect(a2.error).toContain('فضل في السيستم')
    expect(await shop.db.one('SELECT id FROM dbo.customers WHERE app_id = @a', { a: openAppId })).toBeTruthy()
    expect(await snapshot(cloud.db)).toEqual(await snapshot(shop.db))
  })
})

describe('no customer twice with the same name', () => {
  it('an order typed in the system by name, then the same customer from the app: ONE customer with the order and the measurements', async () => {
    const o = (await recordOp(
      shop,
      'tailoring.save',
      { customerName: 'سيف علي خان', fabricSource: 'CUSTOMER', suitPrice: egp(1000), tailorFee: egp(300), orderDate: '2026-12-02' },
      'SHOP',
      '0.1.0'
    )) as { id: number }
    const appId = 1733000000000555
    const id = await send('customer.save', { ...customer, appId, name: 'سيف علي  خان', phone: '', measurements: { chest: '110', waist: '98' } })
    await engine.sendNow()
    const keepId = (await shop.tailoring.get(o.id)).customer_id!
    expect((await answer(id)).result.customerId).toBe(keepId)
    const c = await shop.customers.get(keepId)
    expect(c.app_id).toBe(appId)
    expect(JSON.parse(c.measurements!)).toEqual({ chest: '110', waist: '98' })
    expect((await shop.customers.list({ search: 'سيف' })).total).toBe(1)
    expect(await snapshot(cloud.db)).toEqual(await snapshot(shop.db))
  })

  it('a system screen cannot add a second customer with the same name (spaces ignored)', async () => {
    await expect(recordOp(shop, 'customers.save', { name: 'سيف  علي خان', phone: '01700000001' }, 'SHOP', '0.1.0')).rejects.toThrow('فيه عميل متسجل بالاسم ده')
    const other = (await recordOp(shop, 'customers.save', { name: 'سيف علي خان الصغير' }, 'SHOP', '0.1.0')) as { id: number }
    await expect(recordOp(shop, 'customers.save', { id: other.id, name: 'سيف علي خان' }, 'SHOP', '0.1.0')).rejects.toThrow('فيه عميل متسجل بالاسم ده')
    // editing a customer without changing the name is fine
    await recordOp(shop, 'customers.save', { id: other.id, name: 'سيف علي خان الصغير', phone: '01700000002' }, 'SHOP', '0.1.0')
    await engine.sendNow()
  })
})

describe('merging old duplicates', () => {
  it('finds them by name, moves the orders, keeps the measurements and the app number; the app saving again does not duplicate', async () => {
    // duplicates made by an older version (before the same-name rule)
    const o = (await recordOp(
      shop,
      'tailoring.save',
      { customerName: 'خديجة جوبا', fabricSource: 'CUSTOMER', suitPrice: egp(1000), tailorFee: egp(300), orderDate: '2026-12-02' },
      'SHOP',
      '0.1.0'
    )) as { id: number }
    const appId = 1733000000000777
    const fromApp = { ...customer, appId, name: 'خديجة جوبا', phone: '', measurements: { chest: '96', waist: '80' } }
    await recordOp(shop, 'customers.save', { name: fromApp.name, appId, measurements: fromApp.measurements }, 'SHOP', '0.1.0')
    await engine.sendNow()
    const groups = await shop.customers.duplicates()
    const g = groups.find((x) => x.customers.some((c) => c.app_id === appId))!
    expect(g.customers).toHaveLength(2)
    const keep = g.customers[0] // the one with the order comes first
    expect(keep.orders).toBe(1)
    const r = (await recordOp(shop, 'customers.merge', { keepId: keep.id, ids: g.customers.map((c) => c.id) }, 'SHOP', '0.1.0')) as { merged: number }
    expect(r.merged).toBe(1)
    const c = await shop.customers.get(keep.id)
    expect(c.app_id).toBe(appId)
    expect(JSON.parse(c.measurements!)).toEqual({ chest: '96', waist: '80' })
    expect((await shop.tailoring.get(o.id)).customer_id).toBe(keep.id)
    expect((await shop.customers.duplicates()).some((x) => x.customers.some((y) => y.id === keep.id))).toBe(false)
    // the app edits its customer again: it lands on the merged one
    await send('customer.save', { ...fromApp, measurements: { chest: '97', waist: '80' } })
    await engine.sendNow()
    expect(JSON.parse((await shop.customers.get(keep.id)).measurements!).chest).toBe('97')
    expect((await shop.customers.list({ search: 'خديجة' })).total).toBe(1)
    expect(await snapshot(cloud.db)).toEqual(await snapshot(shop.db))
  })
})
