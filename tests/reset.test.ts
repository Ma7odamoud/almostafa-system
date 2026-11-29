import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { Services } from '../src/main/services'
import { resetAllData } from '../src/main/reset'
import { TEST_CFG, dropTestDb, egp, m, openServices } from './helpers'

const D = '2026-11-28'
let s: Services

beforeAll(async () => {
  await dropTestDb()
  s = await openServices()
  await s.settings.set({ shop_name: 'محل التجربة', shop_phone: '0100' })
  const f = await s.inventory.create({ sku: 'R-1', name: 'قماش', typeName: 'صوف', purchaseCost: egp(100), sellPrice: egp(150), initialQty: m(10), date: D })
  await s.inventory.saveSupplier({ name: 'مورد' })
  await s.sales.create({ date: D, customerName: 'عميل', lines: [{ fabricId: f.id, qty: m(2), unitPrice: egp(150) }] })
  const cat = (await s.expenses.categories())[0]
  await s.expenses.create({ categoryId: cat.id, name: 'x', amount: egp(50), date: D })
})

afterAll(async () => {
  await s?.db.close()
})

describe('reset all data', () => {
  it('refuses without the confirmation word', async () => {
    await expect(resetAllData(s, TEST_CFG, { keepCatalog: true, confirm: 'yes' })).rejects.toThrow(/مسح/)
    expect((await s.sales.list({})).total).toBe(1)
  })

  it('keeps the catalog (zero stock) and settings, wipes every transaction, after a safety backup', async () => {
    const r = await resetAllData(s, TEST_CFG, { keepCatalog: true, confirm: 'مسح' })
    expect(r.safetyBackup).toMatch(/SAFETY\.bak$/)
    s = await openServices()
    const fabrics = await s.inventory.list({})
    expect(fabrics).toHaveLength(1)
    expect(fabrics[0]).toMatchObject({ sku: 'R-1', stock_qty: 0, stock_value: 0, type_name: 'صوف', default_sell_price: egp(150) })
    expect((await s.inventory.suppliers()).map((x) => x.name)).toEqual(['مورد'])
    expect((await s.sales.list({})).total).toBe(0)
    expect((await s.expenses.list({})).total).toBe(0)
    expect(s.settings.get('shop_name')).toBe('محل التجربة')
    expect(s.settings.get('shop_phone')).toBe('0100')
    expect((await s.reports.summary({ from: '2026-01-01', to: '2026-12-31' })).netProfit).toBe(0)
    expect((await s.health.check()).ok).toBe(true)
  })

  it('full wipe removes the catalog too', async () => {
    await resetAllData(s, TEST_CFG, { keepCatalog: false, confirm: 'مسح' })
    s = await openServices()
    expect(await s.inventory.list({})).toHaveLength(0)
    expect((await s.expenses.categories()).length).toBe(6) // default categories re-seeded
  })
})
