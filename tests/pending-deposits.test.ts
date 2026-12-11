import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Services } from '../src/main/services'
import { dropTestDb, egp, m, openServices } from './helpers'

describe('pendingDeposits', () => {
  let s: Services
  let fabricId: number

  beforeAll(async () => {
    await dropTestDb()
    s = await openServices()
    const f = await s.inventory.create({
      sku: 'PD-1',
      name: 'صوف تجريبي',
      purchaseCost: egp(200),
      sellPrice: egp(350),
      initialQty: m(30),
      date: '2026-12-01'
    })
    fabricId = f.id
  }, 60_000)

  afterAll(async () => {
    await s?.db.close()
    await dropTestDb()
  })

  it('excludes completed and fully-paid orders while keeping open or partially-paid orders', async () => {
    // 1) Open (PENDING) with 1,000 deposit on 3,000 -> counted
    await s.tailoring.save({
      customerName: 'عميل مفتوح',
      orderDate: '2026-12-01',
      fabricSource: 'STORE',
      lines: [{ fabricId, qty: m(3) }],
      suitPrice: egp(3000),
      tailorFee: egp(500),
      deposit: egp(1000)
    })

    // 2) Completed and fully paid via completeAndPay -> NOT counted
    const o2 = await s.tailoring.save({
      customerName: 'عميل مكتمل وخالص',
      orderDate: '2026-12-01',
      fabricSource: 'STORE',
      lines: [{ fabricId, qty: m(3) }],
      suitPrice: egp(5000),
      tailorFee: egp(500),
      deposit: egp(2000)
    })
    await s.tailoring.completeAndPay({ id: o2.id, date: '2026-12-02' })

    // 3) Completed but still has unpaid remaining (1,500 paid of 4,000) -> counted until paid
    const o3 = await s.tailoring.save({
      customerName: 'عميل مكتمل عليه باقي',
      orderDate: '2026-12-01',
      fabricSource: 'STORE',
      lines: [{ fabricId, qty: m(3) }],
      suitPrice: egp(4000),
      tailorFee: egp(500),
      deposit: egp(1500)
    })
    await s.tailoring.setStatus({ id: o3.id, status: 'COMPLETED', date: '2026-12-02' })

    // 4) Cancelled order -> NOT counted
    const o4 = await s.tailoring.save({
      customerName: 'عميل ملغي',
      orderDate: '2026-12-01',
      fabricSource: 'STORE',
      lines: [{ fabricId, qty: m(3) }],
      suitPrice: egp(2500),
      tailorFee: egp(400),
      deposit: egp(500)
    })
    await s.tailoring.cancel({ id: o4.id, date: '2026-12-02', reason: 'إلغاء', fabricAction: 'RETURN', sunkCost: 0, refundDeposit: true })

    const before = await s.reports.pendingDeposits()
    expect(before).toEqual({
      orderCount: 2,
      amount: egp(2500),
      remaining: egp(4500)
    })

    // Paying the remaining on order 3 removes it from pendingDeposits immediately
    await s.tailoring.addPayment({ id: o3.id, date: '2026-12-03', kind: 'PAYMENT', amount: egp(2500) })
    const after = await s.reports.pendingDeposits()
    expect(after).toEqual({
      orderCount: 1,
      amount: egp(1000),
      remaining: egp(2000)
    })
  })

  it('allows deleting customers with only cancelled or completed+paid orders while keeping open ones', async () => {
    const cCancelled = await s.customers.save({ name: 'تجربة ملغي' })
    const ordCancelled = await s.tailoring.save({
      customerId: cCancelled.id,
      orderDate: '2026-12-01',
      fabricSource: 'CUSTOMER',
      lines: [],
      suitPrice: egp(5000),
      tailorFee: egp(500)
    })
    await s.tailoring.cancel({ id: ordCancelled.id, date: '2026-12-02', reason: 'تجربة', fabricAction: 'RETURN', sunkCost: 0, refundDeposit: true })

    const cSettled = await s.customers.save({ name: 'عميل مخلص' })
    const ordSettled = await s.tailoring.save({
      customerId: cSettled.id,
      orderDate: '2026-12-01',
      fabricSource: 'CUSTOMER',
      lines: [],
      suitPrice: egp(2000),
      tailorFee: egp(300)
    })
    await s.tailoring.completeAndPay({ id: ordSettled.id, date: '2026-12-02' })

    const cOpen = await s.customers.save({ name: 'عميل لسه شغال' })
    await s.tailoring.save({
      customerId: cOpen.id,
      orderDate: '2026-12-01',
      fabricSource: 'CUSTOMER',
      lines: [],
      suitPrice: egp(3000),
      tailorFee: egp(400),
      deposit: egp(500)
    })

    const res = await s.customers.remove({ ids: [cCancelled.id, cSettled.id, cOpen.id] })
    expect(res.deleted.sort()).toEqual([cCancelled.id, cSettled.id].sort())
    expect(res.kept).toHaveLength(1)
    expect(res.kept[0].id).toBe(cOpen.id)

    // Historical orders remain intact with preserved customer_name
    const hist = await s.tailoring.get(ordCancelled.id)
    expect(hist.customer_id).toBeNull()
    expect(hist.customer_name).toBe('تجربة ملغي')
  })

  it('delivers and settles an order via app inbox order.deliver', async () => {
    const { applyMessage } = await import('../src/main/sync/inbox')
    const { OPS } = await import('../src/main/sync/ops')
    const rec = (kind: keyof typeof OPS, payload: unknown) => (OPS[kind] as (svc: Services, a: unknown) => Promise<unknown>)(s, payload)

    const msgId = '11111111-2222-4333-8444-555555555555'
    await applyMessage(
      s,
      {
        id: 1,
        msgId,
        device: 'phone',
        kind: 'order.create',
        payload: {
          customer: { appId: 901, name: 'عميل تسليم', phone: '01099990001' },
          date: '2026-12-05',
          deposit: 1000,
          items: [{ itemType: 'بدلة', fabricSource: 'CUSTOMER', fabricName: 'صوف', price: 3500, tailorFee: 600 }]
        }
      },
      rec
    )

    await applyMessage(
      s,
      {
        id: 2,
        msgId: '22222222-3333-4444-8555-666666666666',
        device: 'phone',
        kind: 'order.deliver',
        payload: { orderMsgId: msgId, date: '2026-12-06' }
      },
      rec
    )

    const row = await s.db.one<{ status: string; paid: number; remaining: number }>(
      'SELECT status, paid, remaining FROM dbo.v_app_orders WHERE app_msg_id = @m',
      { m: msgId }
    )
    expect(row).toEqual({ status: 'DELIVERED', paid: egp(3500), remaining: 0 })
  })
})

