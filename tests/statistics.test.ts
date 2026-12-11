import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServices, type Services } from '../src/main/services'
import { TEST_AUTH, TEST_CFG, egp, m } from './helpers'
import { dropDb } from './hosted'

const DB_CFG = { server: TEST_CFG.server, database: 'AlmostafaStatsTest', auth: TEST_AUTH }
const BACKUP = () => ({ dir: '', keepAuto: 0, mirrorDir: null })

describe('reports.fabricStatistics (الإحصائيات)', () => {
  let s: Services
  let directOnlyId: number
  let tailoringOnlyId: number
  let bothId: number

  beforeAll(async () => {
    await dropDb(DB_CFG.database)
    s = await createServices(DB_CFG, BACKUP)

    const woolType = await s.inventory.saveType({ name: 'صوف فاخر' })
    directOnlyId = (
      await s.inventory.create({
        sku: 'ST-D1',
        name: 'كشمير مباشر',
        typeId: woolType.id,
        purchaseCost: egp(200),
        sellPrice: egp(350),
        initialQty: m(30),
        date: '2026-11-01'
      })
    ).id
    tailoringOnlyId = (
      await s.inventory.create({
        sku: 'ST-T1',
        name: 'صوف تفصيل فقط',
        typeId: woolType.id,
        purchaseCost: egp(150),
        sellPrice: egp(280),
        initialQty: m(20),
        date: '2026-11-01'
      })
    ).id
    bothId = (
      await s.inventory.create({
        sku: 'ST-B1',
        name: 'دايموند مشترك',
        typeId: woolType.id,
        purchaseCost: egp(100),
        sellPrice: egp(220),
        initialQty: m(40),
        date: '2026-11-01'
      })
    ).id

    // 1. Direct sale on directOnlyId: 6m @ 350 -> revenue 2100, cost 1200, profit 900
    await s.sales.create({
      date: '2026-12-02',
      customerName: 'عميل ١',
      lines: [{ fabricId: directOnlyId, qty: m(6), unitPrice: egp(350) }]
    })

    // 2. Direct sale on directOnlyId that gets REVERSED (must net to 0 and not inflate count)
    const revSale = await s.sales.create({
      date: '2026-12-03',
      customerName: 'عميل ملغي',
      lines: [{ fabricId: directOnlyId, qty: m(4), unitPrice: egp(350) }]
    })
    await s.sales.reverse({ id: revSale.id, date: '2026-12-03', reason: 'مرتجع' })

    // 3. Tailoring order ONLY on tailoringOnlyId: 3.5m (RESERVED -> cost 525 EGP, profit 0)
    await s.tailoring.save({
      customerName: 'عميل تفصيل',
      orderDate: '2026-12-04',
      fabricSource: 'STORE',
      lines: [{ fabricId: tailoringOnlyId, qty: m(3.5) }],
      suitPrice: egp(4000),
      tailorFee: egp(600)
    })

    // 4. Cancelled tailoring order on tailoringOnlyId (must be excluded!)
    const cancelledOrd = await s.tailoring.save({
      customerName: 'عميل تفصيل ملغي',
      orderDate: '2026-12-04',
      fabricSource: 'STORE',
      lines: [{ fabricId: tailoringOnlyId, qty: m(5) }],
      suitPrice: egp(4000),
      tailorFee: egp(600)
    })
    await s.tailoring.cancel({ id: cancelledOrd.id, date: '2026-12-04', reason: 'إلغاء', fabricAction: 'RETURN', sunkCost: 0, refundDeposit: true })

    // 5. BOTH direct sale (5m @ 220 -> rev 1100, profit 600) + tailoring order (4m -> cost 400, profit 0) on bothId => total 9m, 2 ops, total_revenue 1500, profit 600
    await s.sales.create({
      date: '2026-12-05',
      customerName: 'عميل مشترك',
      lines: [{ fabricId: bothId, qty: m(5), unitPrice: egp(220) }]
    })
    await s.tailoring.save({
      customerName: 'عميل مشترك تفصيل',
      orderDate: '2026-12-06',
      fabricSource: 'STORE',
      lines: [{ fabricId: bothId, qty: m(4) }],
      suitPrice: egp(3500),
      tailorFee: egp(500)
    })
  }, 120_000)

  afterAll(async () => {
    await s?.db.close()
    await dropDb(DB_CFG.database)
  })

  it('combines direct sales and tailoring usage with zero double counting, excludes reversals/cancellations, and computes accurate remaining stock', async () => {
    const rows = await s.reports.fabricStatistics({ from: '2026-12-01', to: '2026-12-31' })
    expect(rows.map((r) => r.name)).toEqual(['دايموند مشترك', 'كشمير مباشر', 'صوف تفصيل فقط'])

    const both = rows[0]
    expect(both).toMatchObject({
      fabric_id: bothId,
      sold_qty: m(5),
      tailoring_qty: m(4),
      total_qty: m(9),
      operations_count: 2,
      total_revenue: egp(1500),
      profit: egp(600),
      remaining_stock: m(31) // 40 - 5 sold - 4 reserved
    })

    const direct = rows[1]
    expect(direct).toMatchObject({
      fabric_id: directOnlyId,
      sold_qty: m(6),
      tailoring_qty: 0,
      total_qty: m(6),
      operations_count: 1,
      total_revenue: egp(2100),
      profit: egp(900),
      remaining_stock: m(24) // 30 - 6 sold (reversed 4m returned)
    })

    const tail = rows[2]
    expect(tail).toMatchObject({
      fabric_id: tailoringOnlyId,
      sold_qty: 0,
      tailoring_qty: m(3.5),
      total_qty: m(3.5),
      operations_count: 1,
      total_revenue: egp(525),
      profit: 0,
      remaining_stock: m(16.5) // 20 - 3.5 reserved (cancelled 5m released)
    })
  })

  it('supports All Time (null bounds) and returns empty array for a custom date range with zero sales', async () => {
    const allTime = await s.reports.fabricStatistics({ from: null, to: null })
    expect(allTime).toHaveLength(3)

    const emptyRange = await s.reports.fabricStatistics({ from: '2025-01-01', to: '2025-01-31' })
    expect(emptyRange).toEqual([])
  })
})
