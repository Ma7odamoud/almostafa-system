import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CloudDatabase, UPLOAD_CONFIRM_WORD } from '../src/main/cloud/clouddb'
import { createServices, type Services } from '../src/main/services'
import { SyncEngine } from '../src/main/sync/engine'
import { recordOp } from '../src/main/sync/ops'
import { TEST_AUTH, TEST_CFG, egp, m } from './helpers'
import { dropDb, hostedConfig, makeHostedDb, snapshot } from './hosted'

const SHOP_DB = { server: TEST_CFG.server, database: 'AlmostafaAudit_Shop', auth: TEST_AUTH }
const CLOUD_DB = hostedConfig('AlmostafaAudit_Cloud', 'almostafa_audit_cloud_user')
const BACKUP = () => ({ dir: '', keepAuto: 0, mirrorDir: null })

describe('full system & mobile-app integration audit', () => {
  let shop: Services
  let cloud: Services
  let engine: SyncEngine
  let woolId: number
  let linenId: number
  let dataChangedEvents = 0

  async function sendFromPhone(kind: string, payload: unknown, msgId = randomUUID()): Promise<string> {
    await cloud.db.exec('INSERT INTO dbo.app_inbox(msg_id, device, kind, payload) VALUES (@id, @d, @k, @p)', {
      id: msgId,
      d: 'موبايل محمود',
      k: kind,
      p: JSON.stringify(payload)
    })
    return msgId
  }

  beforeAll(async () => {
    await dropDb(SHOP_DB.database)
    shop = await createServices(SHOP_DB, BACKUP)
    woolId = (
      await shop.inventory.create({
        sku: 'AU-W1',
        name: 'دايموند الحرمين',
        purchaseCost: egp(200),
        sellPrice: egp(350),
        initialQty: m(40),
        date: '2026-12-01'
      })
    ).id
    linenId = (
      await shop.inventory.create({
        sku: 'AU-L1',
        name: 'سلكا مقلم',
        purchaseCost: egp(100),
        sellPrice: egp(180),
        initialQty: m(25),
        date: '2026-12-01'
      })
    ).id

    await makeHostedDb(CLOUD_DB)
    cloud = await createServices(CLOUD_DB, BACKUP)
    const c = await CloudDatabase.open(CLOUD_DB)
    expect((await c.uploadFrom(shop.db, SHOP_DB.database, UPLOAD_CONFIRM_WORD)).equal).toBe(true)
    await c.close()

    engine = new SyncEngine(() => shop, () => CLOUD_DB, '0.1.0', () => {
      dataChangedEvents++
    })
    await engine.start(SHOP_DB.database)
  }, 180_000)

  afterAll(async () => {
    await engine?.close()
    await cloud?.db.close()
    await shop?.db.close()
    await dropDb(SHOP_DB.database)
    await dropDb(CLOUD_DB.database)
  })

  it('1. pendingDeposits excludes completed+paid orders while keeping open or partially-paid orders', async () => {
    const oOpen = (await recordOp(
      shop,
      'tailoring.save',
      {
        customerName: 'عميل مفتوح',
        orderDate: '2026-12-01',
        fabricSource: 'STORE',
        lines: [{ fabricId: woolId, qty: m(3) }],
        suitPrice: egp(3000),
        tailorFee: egp(500),
        deposit: egp(1000)
      },
      'SHOP',
      '0.1.0'
    )) as { id: number }

    const oDone = (await recordOp(
      shop,
      'tailoring.save',
      {
        customerName: 'عميل مكتمل وخالص',
        orderDate: '2026-12-01',
        fabricSource: 'STORE',
        lines: [{ fabricId: woolId, qty: m(3) }],
        suitPrice: egp(5000),
        tailorFee: egp(500),
        deposit: egp(2000)
      },
      'SHOP',
      '0.1.0'
    )) as { id: number }
    await recordOp(shop, 'tailoring.complete', { id: oDone.id, date: '2026-12-02' }, 'SHOP', '0.1.0')

    const oPartial = (await recordOp(
      shop,
      'tailoring.save',
      {
        customerName: 'عميل مكتمل عليه باقي',
        orderDate: '2026-12-01',
        fabricSource: 'STORE',
        lines: [{ fabricId: linenId, qty: m(3) }],
        suitPrice: egp(4000),
        tailorFee: egp(500),
        deposit: egp(1500)
      },
      'SHOP',
      '0.1.0'
    )) as { id: number }
    await recordOp(shop, 'tailoring.status', { id: oPartial.id, status: 'COMPLETED', date: '2026-12-02' }, 'SHOP', '0.1.0')

    expect(await shop.reports.pendingDeposits()).toEqual({
      orderCount: 2,
      amount: egp(2500),
      remaining: egp(4500)
    })

    // Settle both remaining orders so subsequent tests start with 0 pendingDeposits
    await recordOp(shop, 'tailoring.payment', { id: oPartial.id, date: '2026-12-03', kind: 'PAYMENT', amount: egp(2500) }, 'SHOP', '0.1.0')
    await recordOp(shop, 'tailoring.complete', { id: oOpen.id, date: '2026-12-03' }, 'SHOP', '0.1.0')
    expect(await shop.reports.pendingDeposits()).toEqual({ orderCount: 0, amount: 0, remaining: 0 })
    await engine.sendNow()
  })

  it('2. mobile multi-piece order syncs measurements, Arabic digits, deposit, tailoring-fabric-at-cost, setPaid, and order.deliver', async () => {
    // Save customer with full measurements & tailors
    await sendFromPhone('customer.save', {
      appId: 7701,
      name: 'ياسين السودان',
      phone: '01043844742',
      notes: 'عميل مهم',
      jacketNotes: 'زرارين',
      trouserNotes: 'بنسة',
      jacketTailor: 'احمد المصري',
      trouserTailor: 'فايز',
      shirtTailor: 'صبري',
      measurements: { chest: '60', belly: '58', shoulder: '48', sleeve: '67', jacketLen: '76', waist: '54', seat: '62', thigh: '35', trouserLen: '99', leg: '20', fly: '26' }
    })
    await engine.sendNow()

    // Partial customer update with empty measurements must NOT wipe saved measurements
    await sendFromPhone('customer.save', {
      appId: 7701,
      name: 'ياسين السودان',
      phone: '01043844742',
      measurements: {}
    })
    await engine.sendNow()
    const cust = (await shop.customers.list({ search: 'ياسين السودان' })).rows[0]
    expect(cust.jacket_tailor).toBe('احمد المصري')
    expect(JSON.parse(cust.measurements || '{}').chest).toBe('60')

    // Multi-piece order from phone with Arabic-Indic digits and whole-operation deposit (7500 total, 3000 deposit)
    const orderMsgId = await sendFromPhone('order.create', {
      customer: { appId: 7701, name: 'ياسين السودان', phone: '01043844742', measurements: {} },
      orderDate: '2026-12-05',
      dueDate: '2026-12-12',
      deposit: '٣٠٠٠',
      notes: 'طلب 2 قطعة',
      items: [
        { itemType: 'بدلة', fabricSource: 'STORE', fabricId: woolId, fabricName: 'دايموند الحرمين', meters: '٣,٥', price: '٥٥٠٠', tailorFee: '٦٥٠' },
        { itemType: 'بنطلون', fabricSource: 'STORE', fabricId: linenId, fabricName: 'سلكا مقلم', meters: '١.٥', price: '٢٠٠٠', tailorFee: '١٢٥' }
      ]
    })
    const rCreate = await engine.sendNow()
    expect(rCreate.inbox).toEqual({ done: 1, rejected: 0 })

    // Order has full measurements copied from customer, total 7500, paid 3000, remaining 4500
    const vOrd = await cloud.db.one<{ id: number; status: string; suit_price: number; paid: number; remaining: number }>(
      'SELECT id, status, suit_price, paid, remaining FROM dbo.v_app_orders WHERE app_msg_id = @m',
      { m: orderMsgId }
    )
    expect(vOrd).toMatchObject({ status: 'PENDING', suit_price: egp(7500), paid: egp(3000), remaining: egp(4500) })
    const fullOrd = await shop.tailoring.get(vOrd!.id)
    expect(fullOrd.measurements).toContain('60')
    expect(fullOrd.tailor_fee).toBe(egp(775))

    // Tailoring fabric appears in Sales list & v_app_sales tagged TAILORING at COST (3.5*200 + 1.5*100 = 850 EGP, profit = 0)
    const salesDay = await shop.sales.list({ from: '2026-12-05', to: '2026-12-05', page: 1, pageSize: 20 })
    const tailRow = salesDay.rows.find((x) => x.tailoring_order_id === vOrd!.id)
    expect(tailRow).toBeTruthy()
    expect(tailRow).toMatchObject({ source: 'TAILORING', total_qty: m(5), revenue: egp(850), cost: egp(850), profit: 0 })
    const cloudTailSale = await cloud.db.one<{ source: string; revenue: number; cost: number; profit: number }>(
      'SELECT source, revenue, cost, profit FROM dbo.v_app_sales WHERE id = @id',
      { id: -vOrd!.id }
    )
    expect(cloudTailSale).toEqual({ source: 'TAILORING', revenue: egp(850), cost: egp(850), profit: 0 })

    // Financial summary for 2026-12-05 must NOT double-count tailoring fabric in salesRevenue, while customerPayments has 3000
    const sumBefore = await shop.reports.summary({ from: '2026-12-05', to: '2026-12-05' })
    expect(sumBefore.salesRevenue).toBe(0)
    expect(sumBefore.tailoringProfit).toBe(0)
    expect(sumBefore.customerPayments).toBe(egp(3000))
    expect(await shop.reports.pendingDeposits()).toEqual({ orderCount: 1, amount: egp(3000), remaining: egp(4500) })

    // Edit paid UP to 4200, then DOWN to 2500 from phone via order.setPaid
    await sendFromPhone('order.setPaid', { orderMsgId, paid: 4200, date: '2026-12-05' })
    await engine.sendNow()
    expect((await shop.tailoring.get(vOrd!.id)).paid).toBe(egp(4200))

    await sendFromPhone('order.setPaid', { orderMsgId, paid: 2500, date: '2026-12-05' })
    await engine.sendNow()
    expect((await shop.tailoring.get(vOrd!.id)).paid).toBe(egp(2500))
    expect(await shop.reports.pendingDeposits()).toEqual({ orderCount: 1, amount: egp(2500), remaining: egp(5000) })

    // Press "تم التسليم" on phone -> order.deliver settles remaining 5000, marks DELIVERED, recognizes profit, clears pendingDeposits
    await sendFromPhone('order.deliver', { orderMsgId, date: '2026-12-06' })
    const rDeliver = await engine.sendNow()
    expect(rDeliver.inbox).toEqual({ done: 1, rejected: 0 })

    const afterDeliver = await cloud.db.one<{ status: string; paid: number; remaining: number }>(
      'SELECT status, paid, remaining FROM dbo.v_app_orders WHERE app_msg_id = @m',
      { m: orderMsgId }
    )
    expect(afterDeliver).toEqual({ status: 'DELIVERED', paid: egp(7500), remaining: 0 })
    expect(await shop.reports.pendingDeposits()).toEqual({ orderCount: 0, amount: 0, remaining: 0 })

    // Tailoring profit recognized on 2026-12-06: 7500 - 850 (fabric cost) - 775 (tailor fee) = 5875 EGP
    const sumDeliverDay = await shop.reports.summary({ from: '2026-12-06', to: '2026-12-06' })
    expect(sumDeliverDay.tailoringRevenue).toBe(egp(7500))
    expect(sumDeliverDay.tailoringProfit).toBe(egp(5875))
    expect(sumDeliverDay.customerPayments).toBe(egp(5000))
  })

  it('3. mobile fabric sales & expenses sync end-to-end (create + reverse) and settled/cancelled customers delete cleanly', async () => {
    // Fabric sale from phone + reversal
    const saleMsgId = await sendFromPhone('sale.create', {
      date: '2026-12-07',
      customerName: 'عميل قماش',
      customerPhone: '01012345678',
      notes: 'بيع من الموبايل',
      lines: [{ fabricId: woolId, meters: 4, unitPrice: 350 }]
    })
    await engine.sendNow()
    const cloudSale = await cloud.db.one<{ id: number; revenue: number; cost: number; profit: number }>(
      'SELECT id, revenue, cost, profit FROM dbo.v_app_sales WHERE app_msg_id = @m',
      { m: saleMsgId }
    )
    expect(cloudSale).toMatchObject({ revenue: egp(1400), cost: egp(800), profit: egp(600) })

    await sendFromPhone('sale.reverse', { saleId: cloudSale!.id, saleMsgId, date: '2026-12-07', reason: 'مرتجع' })
    await engine.sendNow()
    const afterSaleRev = await cloud.db.one<{ reversed_by_id: number | null }>('SELECT reversed_by_id FROM dbo.v_app_sales WHERE id = @id', { id: cloudSale!.id })
    expect(afterSaleRev?.reversed_by_id).toBeTruthy()

    // Expense category + expense + reversal from phone
    await sendFromPhone('expense.category.save', { name: 'ضيافة المحل' })
    const expMsgId = await sendFromPhone('expense.create', {
      categoryName: 'ضيافة المحل',
      name: 'شاي وقهوة',
      amount: 175,
      date: '2026-12-07',
      notes: 'من الموبايل'
    })
    await engine.sendNow()
    const cloudExp = await cloud.db.one<{ id: number; category_name: string; amount: number }>(
      'SELECT id, category_name, amount FROM dbo.v_app_expenses WHERE app_msg_id = @m',
      { m: expMsgId }
    )
    expect(cloudExp).toMatchObject({ category_name: 'ضيافة المحل', amount: egp(175) })

    await sendFromPhone('expense.reverse', { expenseId: cloudExp!.id, expenseMsgId: expMsgId, date: '2026-12-07', reason: 'خطأ إدخال' })
    await engine.sendNow()
    const afterExpRev = await cloud.db.one<{ reversed_by_id: number | null }>('SELECT reversed_by_id FROM dbo.v_app_expenses WHERE id = @id', { id: cloudExp!.id })
    expect(afterExpRev?.reversed_by_id).toBeTruthy()

    // Delete customer with cancelled order + settled customer (ياسين السودان is now DELIVERED with 0 remaining!)
    const cTest = (await recordOp(shop, 'customers.save', { name: 'تجربة مسح' }, 'SHOP', '0.1.0')) as { id: number }
    const oCancel = (await recordOp(
      shop,
      'tailoring.save',
      { customerId: cTest.id, orderDate: '2026-12-07', fabricSource: 'CUSTOMER', lines: [], suitPrice: egp(5000), tailorFee: egp(500) },
      'SHOP',
      '0.1.0'
    )) as { id: number }
    await recordOp(
      shop,
      'tailoring.cancel',
      { id: oCancel.id, date: '2026-12-07', reason: 'تجربة', fabricAction: 'RETURN', sunkCost: 0, refundDeposit: true },
      'SHOP',
      '0.1.0'
    )

    const yassin = (await shop.customers.list({ search: 'ياسين السودان' })).rows[0]
    const delRes = (await recordOp(shop, 'customers.remove', { ids: [cTest.id, yassin.id] }, 'SHOP', '0.1.0')) as { deleted: number[]; kept: unknown[] }
    expect(delRes.deleted.sort()).toEqual([cTest.id, yassin.id].sort())
    expect(delRes.kept).toHaveLength(0)

    // Push & pull and verify 100% database equality between Shop and Cloud!
    const syncFinal = await engine.sendNow()
    expect(syncFinal.stoppedReason).toBeNull()
    expect(syncFinal.conflicts).toBe(0)
    expect(await snapshot(cloud.db)).toEqual(await snapshot(shop.db))
  })

  it('4. dashboard delivery supports full & partial payment, removes order from due(), and live sync fires onDataChanged only on real incoming changes', async () => {
    const oPartial = (await recordOp(
      shop,
      'tailoring.save',
      {
        customerName: 'عميل تسليم جزئي',
        orderDate: '2026-12-08',
        dueDate: '2026-12-09',
        fabricSource: 'CUSTOMER',
        lines: [],
        suitPrice: egp(3000),
        tailorFee: egp(500),
        deposit: egp(1000)
      },
      'SHOP',
      '0.1.0'
    )) as { id: number }

    // Appears in due orders list before delivery
    expect((await shop.tailoring.due(3)).some((x) => x.id === oPartial.id)).toBe(true)

    // Deliver from Dashboard with partial payment (1200 of 2000 remaining -> 800 remains unpaid on order)
    await recordOp(shop, 'tailoring.status', { id: oPartial.id, status: 'DELIVERED', date: '2026-12-09' }, 'SHOP', '0.1.0')
    await recordOp(shop, 'tailoring.payment', { id: oPartial.id, date: '2026-12-09', kind: 'PAYMENT', amount: egp(1200), note: 'دفعة عند التسليم' }, 'SHOP', '0.1.0')

    // Removed from due() immediately, status DELIVERED, remaining accurately 800 EGP
    expect((await shop.tailoring.due(3)).some((x) => x.id === oPartial.id)).toBe(false)
    const afterPartial = await shop.tailoring.get(oPartial.id)
    expect(afterPartial).toMatchObject({ status: 'DELIVERED', paid: egp(2200), remaining: egp(800) })

    // Idle sync pass must NOT trigger onDataChanged
    await engine.sendNow()
    const beforeIdle = dataChangedEvents
    await engine.sendNow()
    expect(dataChangedEvents).toBe(beforeIdle)

    // Incoming mobile order + delivery MUST trigger onDataChanged & update status().lastDataChangeAt
    const msgId = await sendFromPhone('order.create', {
      customer: { appId: 8802, name: 'عميل تسليم موبايل', phone: '01088990011' },
      orderDate: '2026-12-09',
      dueDate: '2026-12-10',
      deposit: 500,
      items: [{ itemType: 'بدلة', fabricSource: 'CUSTOMER', fabricName: 'قماش عميل', meters: 3, price: 2500, tailorFee: 500 }]
    })
    await engine.sendNow()
    expect(dataChangedEvents).toBe(beforeIdle + 1)

    await sendFromPhone('order.deliver', { orderMsgId: msgId, date: '2026-12-10' })
    await engine.sendNow()
    expect(dataChangedEvents).toBe(beforeIdle + 2)
    expect((await engine.status()).lastDataChangeAt).toBeTruthy()

    const mobOrder = await cloud.db.one<{ status: string; paid: number; remaining: number }>(
      'SELECT status, paid, remaining FROM dbo.v_app_orders WHERE app_msg_id = @m',
      { m: msgId }
    )
    expect(mobOrder).toEqual({ status: 'DELIVERED', paid: egp(2500), remaining: 0 })
    expect(await snapshot(cloud.db)).toEqual(await snapshot(shop.db))
  })
})
