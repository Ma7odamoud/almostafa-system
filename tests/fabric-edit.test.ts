import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Services } from '../src/main/services'
import { dropTestDb, egp, m, openServices } from './helpers'

const D = '2026-11-20'
let s: Services

beforeAll(async () => {
  await dropTestDb()
  s = await openServices()
})

afterAll(async () => {
  await s?.db.close()
})

const base = (f: { id: number; sku: string; name: string }) => ({ id: f.id, sku: f.sku, name: f.name, purchaseCost: egp(140), sellPrice: egp(200), date: '2026-11-29' })
const net = async () => (await s.reports.summary({ from: '2026-01-01', to: '2026-12-31' })).netProfit

describe('editing meters from the fabric form', () => {
  it('corrects the opening balance of a fabric with no transactions (no profit effect)', async () => {
    const f = await s.inventory.create({ sku: 'E-1', name: 'جولدن', purchaseCost: egp(140), initialQty: m(359), date: D })
    expect(f.can_delete).toBe(true)
    const up = await s.inventory.update({ ...base(f), stockQty: m(350) })
    expect(up).toMatchObject({ stock_qty: m(350), initial_qty: m(350), stock_value: egp(140 * 350), can_delete: true })
    const up2 = await s.inventory.update({ ...base(f), stockQty: m(400) })
    expect(up2).toMatchObject({ stock_qty: m(400), stock_value: egp(140 * 400) })
    const mv = await s.inventory.movements(f.id, {})
    expect(mv.rows.every((r) => r.kind === 'OPENING' && r.business_date === D)).toBe(true)
    expect(await net()).toBe(0)
    expect((await s.health.check()).ok).toBe(true)
  })

  it('re-values the opening balance when only the purchase price changes', async () => {
    const f = await s.inventory.create({ sku: 'E-3', name: 'سلاب', purchaseCost: egp(100), initialQty: m(50), date: D })
    const up = await s.inventory.update({ ...base(f), purchaseCost: egp(120) })
    expect(up).toMatchObject({ stock_qty: m(50), stock_value: egp(6000), avg_cost: egp(120), initial_qty: m(50) })
    const up2 = await s.inventory.update({ ...base(f), purchaseCost: egp(90), stockQty: m(60) })
    expect(up2).toMatchObject({ stock_qty: m(60), stock_value: egp(5400), avg_cost: egp(90) })
    const up3 = await s.inventory.update({ ...base(f), purchaseCost: egp(150), stockQty: m(40) })
    expect(up3).toMatchObject({ stock_qty: m(40), stock_value: egp(6000) })
    expect(await net()).toBe(0)
    expect((await s.health.check()).ok).toBe(true)
  })

  it('books a count adjustment once the fabric has transactions', async () => {
    const f = await s.inventory.create({ sku: 'E-2', name: 'صوف', purchaseCost: egp(100), initialQty: m(10), date: D })
    await s.sales.create({ date: D, lines: [{ fabricId: f.id, qty: m(2), unitPrice: egp(150) }] })
    const before = await net()
    const up = await s.inventory.update({ ...base(f), stockQty: m(7), stockReason: 'تالف' })
    expect(up).toMatchObject({ stock_qty: m(7), can_delete: false })
    const mv = await s.inventory.movements(f.id, {})
    expect(mv.rows[0]).toMatchObject({ kind: 'ADJUSTMENT', qty_delta: -m(1), note: 'تالف' })
    expect(await net()).toBe(before - egp(100))
    // unchanged quantity → no movement
    await s.inventory.update({ ...base(f), stockQty: m(7) })
    expect((await s.inventory.movements(f.id, {})).total).toBe(mv.total)
  })
})

describe('deleting a fabric', () => {
  it('deletes a fabric whose only history is its opening balance, with its movements', async () => {
    const f = await s.inventory.create({ sku: 'D-1', name: 'للحذف', purchaseCost: egp(50), initialQty: m(20), date: D })
    await s.inventory.update({ ...base(f), stockQty: m(25) })
    expect(await s.inventory.remove(f.id)).toMatchObject({ deleted: true })
    await expect(s.inventory.get(f.id)).rejects.toThrow()
    expect((await s.inventory.movements(f.id, {})).total).toBe(0)
    expect((await s.health.check()).ok).toBe(true)
  })

  it('deletes a fabric whose only tailoring use was a reservation cancelled before cutting', async () => {
    const f = await s.inventory.create({ sku: 'D-2', name: 'محجوز ثم ألغي', purchaseCost: egp(140), initialQty: m(30), date: D })
    const o = await s.tailoring.save({ fabricSource: 'STORE', lines: [{ fabricId: f.id, qty: m(3) }], suitPrice: egp(3000), tailorFee: egp(700), orderDate: D })
    await s.tailoring.cancel({ id: o.id, date: D, reason: 'إلغاء' })
    expect((await s.inventory.get(f.id)).can_delete).toBe(true)
    await s.inventory.remove(f.id)
    await expect(s.inventory.get(f.id)).rejects.toThrow()
    expect((await s.tailoring.get(o.id)).status).toBe('CANCELLED')
    expect((await s.health.check()).ok).toBe(true)
  })

  it('keeps a fabric that is reserved or was cut for tailoring', async () => {
    const f = await s.inventory.create({ sku: 'D-3', name: 'محجوز', purchaseCost: egp(140), initialQty: m(30), date: D })
    await s.tailoring.save({ fabricSource: 'STORE', lines: [{ fabricId: f.id, qty: m(3) }], suitPrice: egp(3000), tailorFee: egp(700), orderDate: D })
    expect((await s.inventory.get(f.id)).can_delete).toBe(false)
    await expect(s.inventory.remove(f.id)).rejects.toThrow(/أرشفته/)
    await expect(s.db.exec('DELETE FROM dbo.tailoring_fabric_lines WHERE fabric_id=@id', { id: f.id })).rejects.toThrow(/بند قماش/)
  })

  it('refuses a fabric that was sold, and the ledger stays protected outside the app path', async () => {
    const f = (await s.inventory.list({})).find((x) => x.sku === 'E-2')!
    await expect(s.inventory.remove(f.id)).rejects.toThrow(/أرشفته/)
    const g = (await s.inventory.list({})).find((x) => x.sku === 'E-1')!
    await expect(s.db.exec('DELETE FROM dbo.stock_movements WHERE fabric_id=@id', { id: g.id })).rejects.toThrow(/محمية/)
    expect((await s.inventory.get(g.id)).stock_qty).toBe(m(400))
  })
})
