/**
 * Creates a separate DEMO database (AlmostafaStore_Demo) with ~60 days of realistic activity,
 * using the real services (so every rule and ledger is exercised). Never touches AlmostafaStore.
 *   npx tsx scripts/seed-demo.ts
 */
import { createServices } from '../src/main/services'
import { withMaster } from '../src/main/db/sqlserver'
import { addDays, today } from '../src/shared/dates'

const cfg = { server: process.env.ALMOSTAFA_SQL_SERVER ?? '.\\SQL2025', database: 'AlmostafaStore_Demo' }
const egp = (n: number) => Math.round(n * 100)
const m = (n: number) => Math.round(n * 100)

let seed = 42
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648)
const pick = <T>(a: T[]): T => a[Math.floor(rnd() * a.length)]
const between = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1))

async function main() {
  await withMaster(cfg, (q) =>
    q.exec(`IF DB_ID(@db) IS NOT NULL BEGIN DECLARE @s NVARCHAR(MAX) = N'ALTER DATABASE ' + QUOTENAME(@db) + N' SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ' + QUOTENAME(@db); EXEC(@s); END`, {
      db: cfg.database
    })
  )
  const s = await createServices(cfg, () => ({ dir: 'C:\\ProgramData\\AlmostafaSystem\\DemoBackups', keepAuto: 5, mirrorDir: null }))
  const start = addDays(today(), -60)

  const sup1 = await s.inventory.saveSupplier({ name: 'شركة النسيج المصري', phone: '0225550101' })
  const sup2 = await s.inventory.saveSupplier({ name: 'مستورد الأقمشة الإيطالية', phone: '0227770202' })

  const defs = [
    { sku: 'WOOL-101', name: 'صوف إنجليزي كحلي', type: 'صوف', cost: 180, sell: 280, qty: 60, low: 15, sup: sup2.id },
    { sku: 'WOOL-102', name: 'صوف إيطالي رمادي', type: 'صوف', cost: 220, sell: 350, qty: 45, low: 12, sup: sup2.id },
    { sku: 'LIN-201', name: 'كتان أبيض', type: 'كتان', cost: 90, sell: 150, qty: 80, low: 20, sup: sup1.id },
    { sku: 'COT-301', name: 'قطن مصري بيج', type: 'قطن', cost: 70, sell: 120, qty: 100, low: 25, sup: sup1.id },
    { sku: 'CASH-401', name: 'كشمير أسود', type: 'كشمير', cost: 450, sell: 700, qty: 20, low: 8, sup: sup2.id },
    { sku: 'LNG-501', name: 'بطانة ساتان', type: 'بطانة', cost: 35, sell: 60, qty: 150, low: 30, sup: sup1.id }
  ]
  const fabrics = []
  for (const d of defs) {
    fabrics.push(
      await s.inventory.create({ sku: d.sku, name: d.name, typeName: d.type, supplierId: d.sup, purchaseCost: egp(d.cost), sellPrice: egp(d.sell), initialQty: m(d.qty), lowStockQty: m(d.low), date: start })
    )
  }
  const cats = await s.expenses.categories()
  const cat = (n: string) => cats.find((c) => c.name === n)!.id
  const names = ['أحمد محمود', 'محمد علي', 'كريم حسن', 'عمرو سعيد', 'مصطفى إبراهيم', 'خالد عبد الله', 'يوسف شريف', 'طارق فؤاد', 'هشام نبيل', 'إسلام عادل']
  const sellable = fabrics.slice(0, 5)
  const openOrders: { id: number; date: string; stage: number }[] = []

  for (let i = 0; i <= 60; i++) {
    const d = addDays(start, i)
    // restock every 10 days at slightly different prices
    if (i > 0 && i % 10 === 0) {
      const f = pick(sellable)
      const def = defs.find((x) => x.sku === f.sku)!
      await s.purchases.create({ supplierId: def.sup, date: d, lines: [{ fabricId: f.id, qty: m(between(20, 40)), unitCost: egp(def.cost + between(-10, 25)) }] })
    }
    // fabric sales
    for (let k = 0; k < between(0, 3); k++) {
      const f = pick(sellable)
      const cur = await s.inventory.get(f.id)
      const qty = m(between(2, 6) + (rnd() > 0.5 ? 0.5 : 0))
      if (qty > cur.available_qty) continue
      const def = defs.find((x) => x.sku === f.sku)!
      await s.sales.create({ date: d, customerName: rnd() > 0.5 ? pick(names) : null, lines: [{ fabricId: f.id, qty, unitPrice: egp(def.sell - between(0, 3) * 10) }] })
    }
    // new tailoring order every ~3 days
    if (i % 3 === 1) {
      const f = pick(fabrics.slice(0, 5))
      const cur = await s.inventory.get(f.id)
      const customerFabric = rnd() < 0.2
      if (customerFabric || cur.available_qty >= m(4)) {
        const o = await s.tailoring.save({
          customerName: pick(names),
          customerPhone: `010${between(10000000, 99999999)}`,
          description: pick(['بدلة كاملة', 'بدلة + صديري', 'جاكيت', 'بدلة فرح']),
          fabricSource: customerFabric ? 'CUSTOMER' : 'STORE',
          lines: customerFabric ? [] : [{ fabricId: f.id, qty: m(3.5) }, { fabricId: fabrics[5].id, qty: m(2) }],
          suitPrice: egp(customerFabric ? between(12, 18) * 100 : between(30, 55) * 100),
          tailorFee: egp(between(7, 10) * 100),
          extraCosts: egp(between(1, 3) * 50),
          orderDate: d,
          dueDate: addDays(d, 10),
          deposit: egp(between(5, 10) * 100)
        })
        openOrders.push({ id: o.id, date: d, stage: 0 })
      }
    }
    // move orders through the workflow
    for (const o of openOrders) {
      const days = Math.round((new Date(d).getTime() - new Date(o.date).getTime()) / 86400000)
      if (o.stage === 0 && days >= 2) {
        await s.tailoring.setStatus({ id: o.id, status: 'IN_PROGRESS', date: d })
        o.stage = 1
      } else if (o.stage === 1 && days >= 8) {
        await s.tailoring.setStatus({ id: o.id, status: 'COMPLETED', date: d })
        o.stage = 2
      } else if (o.stage === 2 && days >= 10) {
        const ord = await s.tailoring.get(o.id)
        if (ord.remaining > 0) await s.tailoring.addPayment({ id: o.id, date: d, kind: 'PAYMENT', amount: ord.remaining })
        await s.tailoring.setStatus({ id: o.id, status: 'DELIVERED', date: d })
        o.stage = 3
      }
    }
    // expenses
    const dom = Number(d.slice(8, 10))
    if (dom === 1) {
      await s.expenses.create({ categoryId: cat('إيجار'), name: 'إيجار المحل', amount: egp(6000), date: d })
      await s.expenses.create({ categoryId: cat('مرتبات'), name: 'مرتب البائع', amount: egp(4500), date: d })
    }
    if (dom === 10) await s.expenses.create({ categoryId: cat('كهرباء'), name: 'فاتورة الكهرباء', amount: egp(between(600, 900)), date: d })
    if (i % 7 === 3) await s.expenses.create({ categoryId: cat('مواصلات'), name: 'نقل بضاعة', amount: egp(between(80, 200)), date: d })
    if (i === 25) await s.expenses.create({ categoryId: cat('صيانة'), name: 'صيانة ماكينة الخياطة', amount: egp(750), date: d })
  }
  // one cancelled order and one reversed sale for realism
  const extra = await s.tailoring.save({ customerName: 'حسام كمال', fabricSource: 'STORE', lines: [{ fabricId: fabrics[2].id, qty: m(3) }], suitPrice: egp(2500), tailorFee: egp(700), orderDate: addDays(today(), -5), deposit: egp(500) })
  await s.tailoring.cancel({ id: extra.id, date: addDays(today(), -4), reason: 'العميل غير رأيه' })
  const recent = await s.sales.list({ pageSize: 5 })
  if (recent.rows[2]) await s.sales.reverse({ id: recent.rows[2].id, date: today(), reason: 'مرتجع — عيب في القماش' })

  const h = await s.health.check()
  const t = await s.reports.summary({ from: addDays(today(), -29), to: today() })
  console.log('health ok:', h.ok, h.issues, h.stats)
  console.log('last 30 days net profit (EGP):', t.netProfit / 100, 'revenue:', t.totalRevenue / 100)
  await s.db.close()
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
