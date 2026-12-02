/**
 * Phase 3: the owner chooses which fabrics the website shows; the website reads them through one view that
 * holds no cost, and never shows a balance below zero.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { DbConfig } from '../src/main/db/sqlserver'
import { createServices, type Services } from '../src/main/services'
import { recordOp } from '../src/main/sync/ops'
import { TEST_CFG, egp, m } from './helpers'
import { dropDb } from './hosted'

const CFG: DbConfig = { ...TEST_CFG, database: 'AlmostafaWebsiteView' }
const BACKUP = () => ({ dir: '/tmp/almostafa-test-backups', keepAuto: 5, mirrorDir: null })
let s: Services
let linen: number

beforeAll(async () => {
  await dropDb(CFG.database)
  s = await createServices(CFG, BACKUP)
  linen = (await s.inventory.create({ sku: 'L-1', name: 'كتان', typeName: 'كتان', purchaseCost: egp(80), sellPrice: egp(140), initialQty: m(12), date: '2026-12-01' })).id
}, 60_000)

afterAll(async () => {
  await s?.db.close()
})

describe('fabrics on the website', () => {
  it('are hidden until the owner shows them', async () => {
    expect((await s.inventory.get(linen)).show_on_website).toBe(false)
    const f = await recordOp(s, 'fabrics.website', { id: linen, show: true }, 'SHOP', '0.1.0')
    expect((f as { show_on_website: boolean }).show_on_website).toBe(true)
    const [row] = await s.db.query<Record<string, unknown>>(`SELECT * FROM dbo.v_website_fabrics WHERE id = @id`, { id: linen })
    expect(row).toMatchObject({ name: 'كتان', type_name: 'كتان', sell_price: egp(140), available_cm: m(12), show_on_website: true, is_archived: false })
  })

  it('exposes no cost, stock value or supplier', async () => {
    const cols = (await s.db.query<{ name: string }>(`SELECT name FROM sys.columns WHERE object_id = OBJECT_ID('dbo.v_website_fabrics')`)).map((c) => c.name)
    expect(cols.sort()).toEqual(['available_cm', 'id', 'is_archived', 'name', 'sell_price', 'show_on_website', 'sku', 'type_id', 'type_name', 'updated_at'])
  })

  it('shows what is free to sell, and never below zero', async () => {
    await s.sales.create({ date: '2026-12-02', lines: [{ fabricId: linen, qty: m(5), unitPrice: egp(140) }] })
    const row = await s.db.one<{ available_cm: number }>(`SELECT available_cm FROM dbo.v_website_fabrics WHERE id = @id`, { id: linen })
    expect(row?.available_cm).toBe(m(7))
    await s.db.exec(`UPDATE dbo.fabrics SET stock_qty = -100 WHERE id = @id`, { id: linen }) // a late shop sale (plan §3.4)
    expect((await s.db.one<{ available_cm: number }>(`SELECT available_cm FROM dbo.v_website_fabrics WHERE id = @id`, { id: linen }))?.available_cm).toBe(0)
  })
})
