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
})
