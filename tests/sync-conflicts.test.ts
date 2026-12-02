/**
 * Phase 2f: the conflicts screen. A refused shop operation can be tried again after its cause is fixed, or
 * dropped (with everything waiting behind it): the shop then takes the cloud's copy back and both sides are
 * identical again. Applied operations that need a look are marked as reviewed.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { CloudDatabase, UPLOAD_CONFIRM_WORD } from '../src/main/cloud/clouddb'
import { REPLICATED_TABLES } from '../src/main/db/schema'
import type { DbConfig } from '../src/main/db/sqlserver'
import { createServices, type Services } from '../src/main/services'
import { dropRefused, markReviewed, openInCloud, refusedInShop, retryRefused } from '../src/main/sync/conflicts'
import { SyncEngine } from '../src/main/sync/engine'
import { readQueue, recordOp, type OpKind } from '../src/main/sync/ops'
import { queueCounts } from '../src/main/sync/queue'
import { TEST_CFG, egp, m } from './helpers'
import { dropDb, hostedConfig, makeHostedDb, snapshot } from './hosted'

const SHOP: DbConfig = { ...TEST_CFG, database: 'AlmostafaConflShop' }
const CLOUD = hostedConfig('AlmostafaConflCloud', 'almostafa_confl_test')
const OFFLINE: DbConfig = { ...CLOUD, auth: { user: CLOUD.auth!.user, password: 'wrong-password' } }
const D = '2026-12-02'
const BACKUP = () => ({ dir: '/tmp/almostafa-test-backups', keepAuto: 5, mirrorDir: null })

let shop: Services
let cloud: Services
let online = true
let engine: SyncEngine
let wool: number

const op = (kind: OpKind, payload: unknown) => recordOp(shop, kind, payload, 'SHOP', '0.1.0') as Promise<{ id: number }>

const order = (name: string) => ({
  customerName: name,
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

async function expectSame(): Promise<void> {
  const a = await snapshot(shop.db)
  const b = await snapshot(cloud.db)
  for (const t of REPLICATED_TABLES) expect(a[t], t).toEqual(b[t])
}

/** An order made in the shop, cancelled at home, then paid in the shop while offline: refused. */
async function refusedPayment(name: string): Promise<{ orderId: number; seq: number }> {
  const o = await op('tailoring.save', order(name))
  await engine.sendNow()
  await cloud.tailoring.cancel({ id: o.id, date: D, reason: 'العميل لغى', fabricAction: 'RETURN', sunkCost: 0, refundDeposit: false } as never)
  online = false
  await op('tailoring.payment', { id: o.id, kind: 'PAYMENT', amount: egp(500), date: D, note: '' })
  online = true
  const r = await engine.sendNow()
  expect(r.conflicts).toBe(1)
  const [c] = await readQueue(shop, 'CONFLICT', 100)
  return { orderId: o.id, seq: c.seq }
}

beforeAll(async () => {
  await dropDb(SHOP.database)
  shop = await createServices(SHOP, BACKUP)
  wool = (await shop.inventory.create({ sku: 'W-1', name: 'صوف', typeName: 'صوف', purchaseCost: egp(150), sellPrice: egp(250), initialQty: m(30), date: '2026-11-20' })).id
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

describe('a refused operation', () => {
  it('is listed in the shop and, from the home computer, in the cloud', async () => {
    const { seq } = await refusedPayment('أحمد')
    const shopItems = await refusedInShop(shop)
    expect(shopItems).toHaveLength(1)
    expect(shopItems[0]).toMatchObject({ type: 'refused', id: seq, kind: 'tailoring.payment', label: 'دفعة على طلب تفصيل' })
    expect(shopItems[0].reason).not.toBe('')
    const home = await openInCloud(cloud.db, true)
    expect(home.filter((i) => i.type === 'refused')).toHaveLength(1)
    // the shop's own list does not repeat the cloud's copy of a refused item
    expect(await openInCloud(cloud.db, false)).toHaveLength(0)
  })

  it('is sent again when tried again, and listed again if the cause is still there', async () => {
    const [c] = await readQueue(shop, 'CONFLICT', 100)
    await retryRefused(shop, cloud, c.seq)
    expect((await queueCounts(shop.db)).conflict).toBe(0)
    const r = await engine.sendNow()
    expect(r.conflicts).toBe(1) // still cancelled in the cloud: refused again, listed again
    expect(await refusedInShop(shop)).toHaveLength(1)
    expect((await openInCloud(cloud.db, true)).filter((i) => i.type === 'refused')).toHaveLength(1)
  })

  it('is dropped with everything that depends on it; the shop then equals the cloud', async () => {
    const [c] = await readQueue(shop, 'CONFLICT', 100)
    const orderId = (c.payload as { id: number }).id
    // another operation waits behind the refused one (it changes the same order)
    online = false
    await op('tailoring.payment', { id: orderId, kind: 'PAYMENT', amount: egp(100), date: D, note: '' })
    // and an unrelated sale is sent normally
    await op('sales.create', { date: D, lines: [{ fabricId: wool, qty: m(1), unitPrice: egp(250) }] })
    online = true
    const r = await engine.sendNow()
    expect(r.sent).toBe(1)
    expect(r.waiting).toBe(1)
    expect((await refusedInShop(shop))[0].waiting).toBe(1)

    const d = await dropRefused(shop, cloud, c.seq)
    expect(d.dropped).toBe(2)
    expect(await queueCounts(shop.db)).toMatchObject({ pending: 0, conflict: 0 })
    expect((await shop.tailoring.get(orderId)).status).toBe('CANCELLED')
    expect((await shop.tailoring.get(orderId)).paid).toBe(0)
    expect(await openInCloud(cloud.db, true)).toHaveLength(0)
    await engine.sendNow()
    await expectSame()
    expect((await shop.health.check(false)).issues).toEqual([])
    // nothing is erased from the history
    expect(await readQueue(shop, 'DROPPED', 100)).toHaveLength(2)
  })

  it('refuses a second decision on the same item', async () => {
    const [d] = await readQueue(shop, 'DROPPED', 100)
    await expect(retryRefused(shop, cloud, d.seq)).rejects.toThrow('اتحل قبل كده')
  })
})

describe('an applied operation that needs a look', () => {
  it('is listed, then closed as reviewed', async () => {
    const f = await cloud.inventory.get(wool)
    await cloud.sales.create({ date: D, lines: [{ fabricId: wool, qty: f.stock_qty - f.reserved_qty, unitPrice: egp(250) }] })
    online = false
    await op('sales.create', { date: D, lines: [{ fabricId: wool, qty: m(1), unitPrice: egp(250) }] })
    online = true
    expect((await engine.sendNow()).notices).toBe(1)
    const items = await openInCloud(cloud.db, false)
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ type: 'review', kind: 'sales.create', label: 'فاتورة بيع' })
    await markReviewed(cloud.db, items[0].id, 'HOME')
    expect(await openInCloud(cloud.db, true)).toHaveLength(0)
    await expect(markReviewed(cloud.db, items[0].id, 'HOME')).rejects.toThrow('اتراجع قبل كده')
  })
})
