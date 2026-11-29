/**
 * End-to-end financial workflow against a real SQL Server database (AlmostafaStore_Test).
 * Covers the 14 required scenarios in order, sharing state between steps.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Services } from '../src/main/services'
import { dropTestDb, egp, m, openServices } from './helpers'

const D = '2026-11-28' // Saturday — first day of the week
const D2 = '2026-11-30' // Monday, same week & month

let s: Services
let fabricId: number
let firstSaleId: number
let orderId: number

beforeAll(async () => {
  await dropTestDb()
  s = await openServices()
})

afterAll(async () => {
  await s?.db.close()
})

describe('required financial workflow', () => {
  it('1. adds a new fabric product', async () => {
    const f = await s.inventory.create({
      sku: 'WOOL-01',
      name: 'صوف إنجليزي كحلي',
      typeName: 'صوف',
      purchaseCost: egp(150),
      sellPrice: egp(250),
      initialQty: 0,
      lowStockQty: m(10),
      date: D
    })
    fabricId = f.id
    expect(f.sku).toBe('WOOL-01')
    expect(f.type_name).toBe('صوف')
    expect(f.stock_qty).toBe(0)
    expect(f.stock_value).toBe(0)
  })

  it('2. records fabric purchases (stock in at cost — not an expense)', async () => {
    await s.purchases.create({ date: D, lines: [{ fabricId, qty: m(50), unitCost: egp(150) }] })
    await s.purchases.create({ date: D, lines: [{ fabricId, qty: m(30), unitCost: egp(170) }] })
    const f = await s.inventory.get(fabricId)
    expect(f.stock_qty).toBe(m(80))
    expect(f.stock_value).toBe(egp(50 * 150 + 30 * 170)) // 12,600.00
    expect(f.avg_cost).toBe(egp(157.5))
    expect(f.last_purchase_cost).toBe(egp(170))
    const sum = await s.reports.summary({ from: D, to: D })
    expect(sum.expenses).toBe(0) // purchases never hit expenses
    expect(sum.purchasesTotal).toBe(egp(12600))
  })

  it('3. sells 5 meters at a different price than the default', async () => {
    const sale = await s.sales.create({ date: D, customerName: 'أحمد علي', customerPhone: '01000000001', lines: [{ fabricId, qty: m(5), unitPrice: egp(230) }] })
    firstSaleId = sale.id
    expect(sale.invoice_no).toMatch(/^S-\d{6}$/)
    expect(sale.revenue).toBe(egp(1150)) // 5 × 230
    expect(sale.cost).toBe(egp(787.5)) // 5 × 157.50 weighted average
    expect(sale.lines![0].unit_cost).toBe(egp(157.5))
  })

  it('4. deducts exactly 5 meters from stock', async () => {
    const f = await s.inventory.get(fabricId)
    expect(f.stock_qty).toBe(m(75))
    expect(f.stock_value).toBe(egp(12600 - 787.5))
  })

  it('5. computes the correct gross profit', async () => {
    const sale = await s.sales.get(firstSaleId)
    expect(sale.profit).toBe(egp(1150 - 787.5)) // 362.50
    const sum = await s.reports.summary({ from: D, to: D })
    expect(sum.salesRevenue).toBe(egp(1150))
    expect(sum.salesCost).toBe(egp(787.5))
    expect(sum.salesProfit).toBe(egp(362.5))
    expect(sum.salesQty).toBe(m(5))
    expect(sum.salesCount).toBe(1)
  })

  it('6. creates a tailoring order (fabric reserved, no P&L yet)', async () => {
    const o = await s.tailoring.save({
      customerName: 'محمود حسن',
      customerPhone: '01000000002',
      description: 'بدلة كاملة',
      fabricSource: 'STORE',
      lines: [{ fabricId, qty: m(3.5) }],
      suitPrice: egp(3500),
      tailorFee: egp(800),
      extraCosts: egp(150),
      orderDate: D,
      deposit: egp(1000)
    })
    orderId = o.id
    expect(o.status).toBe('PENDING')
    expect(o.paid).toBe(egp(1000))
    expect(o.remaining).toBe(egp(2500))
    const f = await s.inventory.get(fabricId)
    expect(f.stock_qty).toBe(m(75)) // not consumed yet
    expect(f.reserved_qty).toBe(m(3.5))
    expect(f.available_qty).toBe(m(71.5))
    // reserved fabric cannot be sold to someone else
    await expect(s.sales.create({ date: D, lines: [{ fabricId, qty: m(72), unitPrice: egp(250) }] })).rejects.toThrow(/غير كافية/)
    const sum = await s.reports.summary({ from: D, to: D })
    expect(sum.tailoringRevenue).toBe(0)
  })

  it('7. consumes fabric from inventory when work starts', async () => {
    const o = await s.tailoring.setStatus({ id: orderId, status: 'IN_PROGRESS', date: D })
    expect(o.status).toBe('IN_PROGRESS')
    const f = await s.inventory.get(fabricId)
    expect(f.stock_qty).toBe(m(71.5))
    expect(f.reserved_qty).toBe(0)
    expect(o.lines![0].state).toBe('CONSUMED')
    expect(o.lines![0].cost).toBe(egp(551.25)) // 3.5 × 157.50
    expect(f.stock_value).toBe(egp(12600 - 787.5 - 551.25))
    // internal consumption is NOT a fabric sale
    const sum = await s.reports.summary({ from: D, to: D })
    expect(sum.salesRevenue).toBe(egp(1150))
    expect(sum.salesQty).toBe(m(5))
  })

  it('8. recognizes the correct tailoring profit on completion — exactly once', async () => {
    const o = await s.tailoring.setStatus({ id: orderId, status: 'COMPLETED', date: D })
    expect(o.status).toBe('COMPLETED')
    expect(o.fabric_cost).toBe(egp(551.25))
    // 3500 − 551.25 − (800 + 150) = 1998.75
    expect(o.profit).toBe(egp(1998.75))
    expect(o.profit_is_projected).toBe(false)
    await expect(s.tailoring.setStatus({ id: orderId, status: 'COMPLETED', date: D })).rejects.toThrow()
    const delivered = await s.tailoring.setStatus({ id: orderId, status: 'DELIVERED', date: D })
    expect(delivered.entries!.filter((e) => e.kind === 'RECOGNITION')).toHaveLength(1)
    const sum = await s.reports.summary({ from: D, to: D })
    expect(sum.tailoringRevenue).toBe(egp(3500))
    expect(sum.tailoringFabricCost).toBe(egp(551.25))
    expect(sum.tailoringCost).toBe(egp(950))
    expect(sum.tailoringProfit).toBe(egp(1998.75))
    expect(sum.tailoringCount).toBe(1)
  })

  it('9. records business expenses', async () => {
    const cats = await s.expenses.categories()
    const rent = cats.find((c) => c.name === 'إيجار')!
    const elec = cats.find((c) => c.name === 'كهرباء')!
    await s.expenses.create({ categoryId: rent.id, name: 'إيجار المحل', amount: egp(1000), date: D })
    await s.expenses.create({ categoryId: elec.id, name: 'فاتورة الكهرباء', amount: egp(450.5), date: D })
    const totals = await s.expenses.totals({ day: { from: D, to: D } })
    expect(totals.day).toBe(egp(1450.5))
  })

  it('10. computes the final daily net profit without double counting', async () => {
    const sum = await s.reports.summary({ from: D, to: D })
    // fabric gross profit + tailoring profit − expenses
    expect(sum.netProfit).toBe(egp(362.5) + egp(1998.75) - egp(1450.5)) // 910.75
    expect(sum.totalRevenue).toBe(egp(1150 + 3500))
    // fabric used in tailoring appears once (inside tailoring), never as a sale cost or expense
    expect(sum.salesCost).toBe(egp(787.5))
    expect(sum.expenses).toBe(egp(1450.5))
  })

  it('11. weekly & monthly reports aggregate consistently', async () => {
    await s.sales.create({ date: D2, lines: [{ fabricId, qty: m(2), unitPrice: egp(250) }] })
    const week = await s.reports.summary({ from: '2026-11-28', to: '2026-12-04' })
    const month = await s.reports.summary({ from: '2026-11-01', to: '2026-11-30' })
    const d1 = await s.reports.summary({ from: D, to: D })
    const d2 = await s.reports.summary({ from: D2, to: D2 })
    expect(week.netProfit).toBe(d1.netProfit + d2.netProfit)
    expect(month.netProfit).toBe(week.netProfit)
    expect(d2.salesRevenue).toBe(egp(500))

    const weekly = await s.reports.series({ from: '2026-11-01', to: '2026-11-30', bucket: 'week' })
    const wk = weekly.find((w) => w.bucket === '2026-11-28')!
    expect(wk.netProfit).toBe(month.netProfit)
    const daily = await s.reports.series({ from: '2026-11-01', to: '2026-11-30', bucket: 'day' })
    expect(daily).toHaveLength(30)
    expect(daily.reduce((a, p) => a + p.netProfit, 0)).toBe(month.netProfit)
    const monthly = await s.reports.series({ from: '2026-01-01', to: '2026-12-31', bucket: 'month' })
    expect(monthly).toHaveLength(12)
    expect(monthly.find((p) => p.bucket === '2026-11-01')!.totalRevenue).toBe(month.totalRevenue)
  })

  it('12. all data survives an application restart', async () => {
    const before = await s.reports.summary({ from: '2026-11-01', to: '2026-11-30' })
    const fabricBefore = await s.inventory.get(fabricId)
    await s.db.close()
    s = await openServices()
    const after = await s.reports.summary({ from: '2026-11-01', to: '2026-11-30' })
    expect(after).toEqual(before)
    expect(await s.inventory.get(fabricId)).toEqual(fabricBefore)
    expect((await s.health.check()).ok).toBe(true)
  })

  it('13. creates a backup and restores it successfully', async () => {
    const backup = await s.backup.backup('MANUAL')
    expect(backup.size).toBeGreaterThan(0)
    const before = await s.reports.summary({ from: '2026-11-01', to: '2026-11-30' })
    const stockBefore = (await s.inventory.get(fabricId)).stock_qty
    // change data after the backup
    await s.sales.create({ date: D2, lines: [{ fabricId, qty: m(10), unitPrice: egp(240) }] })
    expect((await s.inventory.get(fabricId)).stock_qty).toBe(stockBefore - m(10))
    const res = await s.backup.restore(backup.path)
    expect(res.safetyBackup).toMatch(/SAFETY\.bak$/)
    expect(await s.reports.summary({ from: '2026-11-01', to: '2026-11-30' })).toEqual(before)
    expect((await s.inventory.get(fabricId)).stock_qty).toBe(stockBefore)
    expect((await s.health.check(true)).ok).toBe(true)
  })

  it('14. reverses a sale without changing the historical day', async () => {
    const dayBefore = await s.reports.summary({ from: D, to: D })
    const stockBefore = await s.inventory.get(fabricId)
    const rev = await s.sales.reverse({ id: firstSaleId, date: D2, reason: 'العميل أرجع القماش' })
    expect(rev.reversal_of_id).toBe(firstSaleId)
    expect(rev.revenue).toBe(-egp(1150))
    // original day untouched
    expect(await s.reports.summary({ from: D, to: D })).toEqual(dayBefore)
    // correction day carries the negative entry
    const d2 = await s.reports.summary({ from: D2, to: D2 })
    expect(d2.salesRevenue).toBe(egp(500) - egp(1150))
    // stock returns at the ORIGINAL cost
    const f = await s.inventory.get(fabricId)
    expect(f.stock_qty).toBe(stockBefore.stock_qty + m(5))
    expect(f.stock_value).toBe(stockBefore.stock_value + egp(787.5))
    // cannot reverse twice, cannot reverse a reversal, original marked
    await expect(s.sales.reverse({ id: firstSaleId, date: D2, reason: 'x' })).rejects.toThrow(/من قبل/)
    await expect(s.sales.reverse({ id: rev.id, date: D2, reason: 'x' })).rejects.toThrow()
    expect((await s.sales.get(firstSaleId)).reversed_by_id).toBe(rev.id)
    expect((await s.health.check()).ok).toBe(true)
  })
})

describe('edge cases', () => {
  it('rejects zero / negative quantities and prices', async () => {
    await expect(s.sales.create({ date: D, lines: [{ fabricId, qty: 0, unitPrice: egp(10) }] })).rejects.toThrow()
    await expect(s.sales.create({ date: D, lines: [{ fabricId, qty: -100, unitPrice: egp(10) }] })).rejects.toThrow()
    await expect(s.sales.create({ date: D, lines: [{ fabricId, qty: 100, unitPrice: -5 }] })).rejects.toThrow()
    await expect(s.purchases.create({ date: D, lines: [{ fabricId, qty: 100, unitCost: -1 }] })).rejects.toThrow()
    await expect(s.expenses.create({ categoryId: 1, name: 'x', amount: 0, date: D })).rejects.toThrow()
    await expect(s.sales.create({ date: '2026-13-40', lines: [{ fabricId, qty: 100, unitPrice: 100 }] })).rejects.toThrow()
  })

  it('a multi-line sale that fails part-way changes nothing (atomic)', async () => {
    const other = await s.inventory.create({ sku: 'LIN-01', name: 'كتان', purchaseCost: egp(80), sellPrice: egp(120), initialQty: m(10), date: D })
    const before = [await s.inventory.get(fabricId), await s.inventory.get(other.id)]
    const salesBefore = (await s.sales.list({})).total
    await expect(
      s.sales.create({
        date: D2,
        lines: [
          { fabricId, qty: m(2), unitPrice: egp(250) },
          { fabricId: other.id, qty: m(11), unitPrice: egp(120) } // only 10 m available
        ]
      })
    ).rejects.toThrow(/غير كافية/)
    expect([await s.inventory.get(fabricId), await s.inventory.get(other.id)]).toEqual(before)
    expect((await s.sales.list({})).total).toBe(salesBefore)
  })

  it('two lines of the same fabric in one invoice are costed in sequence', async () => {
    const f = await s.inventory.create({ sku: 'SEQ-01', name: 'قماش تجربة', purchaseCost: egp(100), initialQty: m(3), date: D })
    await s.purchases.create({ date: D, lines: [{ fabricId: f.id, qty: m(3), unitCost: egp(101) }] }) // pool 6 m = 603.00
    const sale = await s.sales.create({ date: D, lines: [{ fabricId: f.id, qty: m(3), unitPrice: egp(150) }, { fabricId: f.id, qty: m(3), unitPrice: egp(150) }] })
    expect(sale.cost).toBe(egp(603)) // whole pool, no orphan piasters
    const after = await s.inventory.get(f.id)
    expect(after.stock_qty).toBe(0)
    expect(after.stock_value).toBe(0)
  })

  it('price edits never change historical transactions', async () => {
    const sale = await s.sales.get(firstSaleId)
    const f = await s.inventory.get(fabricId)
    await s.inventory.update({ id: fabricId, sku: f.sku, name: f.name, typeId: f.type_id, purchaseCost: egp(999), sellPrice: egp(1999) })
    expect(await s.sales.get(firstSaleId)).toEqual(sale)
    expect((await s.inventory.get(fabricId)).stock_value).toBe(f.stock_value) // stock value untouched
  })

  it('database refuses to delete or silently edit financial records', async () => {
    await expect(s.db.exec('DELETE FROM dbo.sales WHERE id=@id', { id: firstSaleId })).rejects.toThrow(/لا يمكن حذف/)
    await expect(s.db.exec('UPDATE dbo.sales SET revenue = revenue + 1, profit = profit + 1 WHERE id=@id', { id: firstSaleId })).rejects.toThrow(/لا يمكن تعديل/)
    await expect(s.db.exec('DELETE FROM dbo.stock_movements')).rejects.toThrow()
    await expect(s.db.exec('UPDATE dbo.tailoring_entries SET profit = 0, revenue = 0, fabric_cost = 0, tailoring_cost = 0')).rejects.toThrow()
    await expect(s.db.exec('UPDATE dbo.tailoring_orders SET suit_price = 1 WHERE id=@id', { id: orderId })).rejects.toThrow()
    await expect(s.inventory.remove(fabricId)).rejects.toThrow(/أرشفته/)
  })

  it('a fabric with no history can be deleted', async () => {
    const f = await s.inventory.create({ sku: 'TMP-01', name: 'مؤقت', purchaseCost: egp(10), date: D })
    await s.inventory.remove(f.id)
    await expect(s.inventory.get(f.id)).rejects.toThrow()
  })

  it('cancelling a pending order releases the reservation (no P&L)', async () => {
    const o = await s.tailoring.save({ fabricSource: 'STORE', lines: [{ fabricId, qty: m(3) }], suitPrice: egp(3000), tailorFee: egp(700), orderDate: D2, deposit: egp(500) })
    expect((await s.inventory.get(fabricId)).reserved_qty).toBe(m(3))
    const c = await s.tailoring.cancel({ id: o.id, date: D2, reason: 'العميل ألغى' })
    expect(c.status).toBe('CANCELLED')
    expect(c.paid).toBe(0) // deposit refunded
    expect((await s.inventory.get(fabricId)).reserved_qty).toBe(0)
    expect(c.entries).toHaveLength(0)
  })

  it('cancelling after cutting: return to stock at original cost, or write off as a loss', async () => {
    const f0 = await s.inventory.get(fabricId)
    const a = await s.tailoring.save({ fabricSource: 'STORE', lines: [{ fabricId, qty: m(3) }], suitPrice: egp(3000), tailorFee: egp(700), orderDate: D2 })
    await s.tailoring.setStatus({ id: a.id, status: 'IN_PROGRESS', date: D2 })
    await s.tailoring.cancel({ id: a.id, date: D2, reason: 'إلغاء', fabricAction: 'RETURN' })
    const f1 = await s.inventory.get(fabricId)
    expect(f1.stock_qty).toBe(f0.stock_qty)
    expect(f1.stock_value).toBe(f0.stock_value)

    const dayBefore = await s.reports.summary({ from: D2, to: D2 })
    const b = await s.tailoring.save({ fabricSource: 'STORE', lines: [{ fabricId, qty: m(3) }], suitPrice: egp(3000), tailorFee: egp(700), orderDate: D2 })
    const started = await s.tailoring.setStatus({ id: b.id, status: 'IN_PROGRESS', date: D2 })
    const cut = started.lines![0].cost!
    const c = await s.tailoring.cancel({ id: b.id, date: D2, reason: 'القماش تلف', fabricAction: 'WASTE', sunkCost: egp(200) })
    expect(c.profit).toBe(-(cut + egp(200)))
    const dayAfter = await s.reports.summary({ from: D2, to: D2 })
    expect(dayAfter.tailoringProfit - dayBefore.tailoringProfit).toBe(-(cut + egp(200)))
    expect(dayAfter.netProfit - dayBefore.netProfit).toBe(-(cut + egp(200)))
    await expect(s.tailoring.setStatus({ id: b.id, status: 'COMPLETED', date: D2 })).rejects.toThrow()
  })

  it('customer-supplied fabric: profit = price − tailor fee − extras', async () => {
    const o = await s.tailoring.save({ fabricSource: 'CUSTOMER', suitPrice: egp(1500), tailorFee: egp(700), extraCosts: egp(50), orderDate: D2 })
    const done = await s.tailoring.setStatus({ id: o.id, status: 'DELIVERED', date: D2 })
    expect(done.fabric_cost).toBe(0)
    expect(done.profit).toBe(egp(750))
    expect(done.completed_date).toBe(D2)
  })

  it('post-completion discount is an adjustment on its own date', async () => {
    const before = await s.tailoring.get(orderId)
    const dayD = await s.reports.summary({ from: D, to: D })
    const adj = await s.tailoring.adjust({ id: orderId, date: D2, revenueDelta: -egp(100), note: 'خصم بعد التسليم' })
    expect(adj.profit).toBe(before.profit - egp(100))
    expect(await s.reports.summary({ from: D, to: D })).toEqual(dayD)
    await expect(s.tailoring.cancel({ id: orderId, date: D2, reason: 'x' })).rejects.toThrow(/تسوية/)
  })

  it('payments cannot exceed what is due; refunds cannot exceed what was paid', async () => {
    const o = await s.tailoring.get(orderId) // revenue now 3400, paid 1000
    await expect(s.tailoring.addPayment({ id: orderId, date: D2, kind: 'PAYMENT', amount: o.remaining + 1 })).rejects.toThrow()
    const paid = await s.tailoring.addPayment({ id: orderId, date: D2, kind: 'PAYMENT', amount: o.remaining })
    expect(paid.remaining).toBe(0)
    await expect(s.tailoring.addPayment({ id: orderId, date: D2, kind: 'REFUND', amount: paid.paid + 1 })).rejects.toThrow()
  })

  it('expense reversal leaves the original day intact', async () => {
    const list = await s.expenses.list({ from: D, to: D })
    const e = list.rows.find((x) => x.amount === egp(450.5))!
    const dayD = await s.reports.summary({ from: D, to: D })
    await s.expenses.reverse({ id: e.id, date: D2, reason: 'مسجل بالخطأ' })
    expect(await s.reports.summary({ from: D, to: D })).toEqual(dayD)
    const totals = await s.expenses.totals({ d2: { from: D2, to: D2 } })
    expect(totals.d2).toBe(-egp(450.5))
  })

  it('stock count adjustment books a gain/loss line in the P&L', async () => {
    const f = await s.inventory.get(fabricId)
    const before = await s.reports.summary({ from: D2, to: D2 })
    const r = await s.inventory.adjust({ fabricId, countedQty: f.stock_qty - m(1), date: D2, reason: 'جرد' })
    expect(r.qtyDelta).toBe(-m(1))
    const after = await s.reports.summary({ from: D2, to: D2 })
    expect(after.inventoryAdjustments - before.inventoryAdjustments).toBe(r.valueDelta)
    expect(after.netProfit - before.netProfit).toBe(r.valueDelta)
  })

  it('history, filters and the unified transaction list work', async () => {
    const all = await s.reports.transactions({ from: D, to: D2 })
    expect(all.total).toBeGreaterThan(5)
    const onlyExp = await s.reports.transactions({ from: D, to: D2, types: ['EXPENSE'] })
    expect(onlyExp.rows.every((r) => r.type === 'EXPENSE')).toBe(true)
    const byFabric = await s.reports.transactions({ fabricId, types: ['SALE'] })
    expect(byFabric.rows.length).toBeGreaterThan(0)
    const perf = await s.reports.fabricPerformance({ from: D, to: D2 })
    expect(perf.find((p) => p.fabric_id === fabricId)!.tailoring_qty).toBeGreaterThan(0)
    const byCat = await s.reports.expensesByCategory({ from: D, to: D2 })
    expect(byCat.find((c) => c.name === 'إيجار')!.amount).toBe(egp(1000))
  })

  it('ledger reconciles with cached balances after everything', async () => {
    const h = await s.health.check()
    expect(h.issues).toEqual([])
  })
})
