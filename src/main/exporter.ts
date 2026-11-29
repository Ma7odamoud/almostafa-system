import { writeFile } from 'node:fs/promises'
import { BrowserWindow } from 'electron'
import ExcelJS from 'exceljs'
import { formatDateAr } from '@shared/dates'
import { egpPlain, formatEGP, formatMeters } from '@shared/money'
import type { CategoryTotal, FabricPerformance, FinancialSummary, SeriesPoint, TailoringPerformance, TransactionRow } from '@shared/types'
import type { Services } from './services'

export interface ReportExportInput {
  from: string
  to: string
  bucket: 'day' | 'week' | 'month' | 'year'
  title: string
}

export interface ReportData {
  input: ReportExportInput
  shopName: string
  summary: FinancialSummary
  series: SeriesPoint[]
  fabrics: FabricPerformance[]
  categories: CategoryTotal[]
  tailoring: TailoringPerformance
  transactions: TransactionRow[]
}

export async function collectReport(s: Services, input: ReportExportInput): Promise<ReportData> {
  const range = { from: input.from, to: input.to }
  const [summary, series, fabrics, categories, tailoring, tx] = await Promise.all([
    s.reports.summary(range),
    s.reports.series({ ...range, bucket: input.bucket }),
    s.reports.fabricPerformance(range),
    s.reports.expensesByCategory(range),
    s.reports.tailoringPerformance(range),
    s.reports.transactions({ ...range, page: 1, pageSize: 500 })
  ])
  // export every transaction in the period, not just the first page
  let transactions = tx.rows
  for (let page = 2; transactions.length < tx.total; page++) {
    const more = await s.reports.transactions({ ...range, page, pageSize: 500 })
    if (more.rows.length === 0) break
    transactions = transactions.concat(more.rows)
  }
  return { input, shopName: s.settings.get('shop_name'), summary, series, fabrics, categories, tailoring, transactions }
}

export function summaryRows(s: FinancialSummary): [string, number | string][] {
  return [
    ['مبيعات القماش (الإيراد)', s.salesRevenue],
    ['تكلفة القماش المباع', s.salesCost],
    ['مجمل ربح بيع القماش', s.salesProfit],
    ['أمتار مباعة', formatMeters(s.salesQty)],
    ['عدد فواتير البيع', s.salesCount],
    ['إيراد التفصيل', s.tailoringRevenue],
    ['تكلفة قماش التفصيل', s.tailoringFabricCost],
    ['تكلفة الترزي والإضافات', s.tailoringCost],
    ['صافي ربح التفصيل', s.tailoringProfit],
    ['عدد البدل المكتملة', s.tailoringCount],
    ['إجمالي الإيرادات', s.totalRevenue],
    ['المصروفات', s.expenses],
    ['تسويات الجرد', s.inventoryAdjustments],
    ['صافي الربح', s.netProfit],
    ['مشتريات القماش (للعلم — ليست مصروفاً)', s.purchasesTotal],
    ['مدفوعات عملاء التفصيل (للعلم)', s.customerPayments]
  ]
}

const TX_TYPE: Record<string, string> = {
  SALE: 'بيع قماش',
  TAILORING: 'تفصيل',
  EXPENSE: 'مصروف',
  PURCHASE: 'شراء قماش',
  ADJUSTMENT: 'تسوية جرد',
  PAYMENT: 'دفعة عميل'
}

const money = (p: number) => p / 100

export async function exportExcel(d: ReportData, path: string): Promise<void> {
  const wb = new ExcelJS.Workbook()
  wb.creator = d.shopName
  wb.created = new Date()
  const head = (ws: ExcelJS.Worksheet) => {
    ws.getRow(1).font = { bold: true, color: { argb: 'FFFFFFFF' } }
    ws.getRow(1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1F3A5F' } }
    ws.getRow(1).alignment = { horizontal: 'center' }
  }
  const moneyFmt = '#,##0.00'

  const sum = wb.addWorksheet('الملخص', { views: [{ rightToLeft: true }] })
  sum.columns = [
    { header: 'البند', key: 'k', width: 42 },
    { header: 'القيمة (ج.م)', key: 'v', width: 20, style: { numFmt: moneyFmt } }
  ]
  sum.addRow({ k: d.input.title, v: '' })
  sum.addRow({ k: `من ${d.input.from} إلى ${d.input.to}`, v: '' })
  for (const [k, v] of summaryRows(d.summary)) {
    const isCount = k.startsWith('عدد') || k.startsWith('أمتار')
    sum.addRow({ k, v: typeof v === 'number' && !isCount ? money(v) : v })
  }
  head(sum)

  const ser = wb.addWorksheet('حسب الفترة', { views: [{ rightToLeft: true }] })
  ser.columns = [
    { header: 'الفترة', key: 'b', width: 14 },
    { header: 'إيراد القماش', key: 'sr', width: 16, style: { numFmt: moneyFmt } },
    { header: 'ربح القماش', key: 'sp', width: 16, style: { numFmt: moneyFmt } },
    { header: 'إيراد التفصيل', key: 'tr', width: 16, style: { numFmt: moneyFmt } },
    { header: 'ربح التفصيل', key: 'tp', width: 16, style: { numFmt: moneyFmt } },
    { header: 'المصروفات', key: 'ex', width: 16, style: { numFmt: moneyFmt } },
    { header: 'تسويات', key: 'adj', width: 12, style: { numFmt: moneyFmt } },
    { header: 'إجمالي الإيراد', key: 'rev', width: 16, style: { numFmt: moneyFmt } },
    { header: 'صافي الربح', key: 'net', width: 16, style: { numFmt: moneyFmt } }
  ]
  for (const p of d.series)
    ser.addRow({
      b: p.bucket,
      sr: money(p.salesRevenue),
      sp: money(p.salesProfit),
      tr: money(p.tailoringRevenue),
      tp: money(p.tailoringProfit),
      ex: money(p.expenses),
      adj: money(p.inventoryAdjustments),
      rev: money(p.totalRevenue),
      net: money(p.netProfit)
    })
  head(ser)

  const fab = wb.addWorksheet('أداء الأقمشة', { views: [{ rightToLeft: true }] })
  fab.columns = [
    { header: 'الكود', key: 'sku', width: 12 },
    { header: 'القماش', key: 'name', width: 26 },
    { header: 'النوع', key: 'type', width: 14 },
    { header: 'أمتار مباعة', key: 'q', width: 12, style: { numFmt: '0.00' } },
    { header: 'الإيراد', key: 'r', width: 14, style: { numFmt: moneyFmt } },
    { header: 'التكلفة', key: 'c', width: 14, style: { numFmt: moneyFmt } },
    { header: 'الربح', key: 'p', width: 14, style: { numFmt: moneyFmt } },
    { header: 'أمتار للتفصيل', key: 'tq', width: 13, style: { numFmt: '0.00' } },
    { header: 'تكلفة قماش التفصيل', key: 'tc', width: 18, style: { numFmt: moneyFmt } }
  ]
  for (const f of d.fabrics)
    fab.addRow({ sku: f.sku, name: f.name, type: f.type_name ?? '', q: f.sold_qty / 100, r: money(f.revenue), c: money(f.cost), p: money(f.profit), tq: f.tailoring_qty / 100, tc: money(f.tailoring_cost) })
  head(fab)

  const cat = wb.addWorksheet('المصروفات', { views: [{ rightToLeft: true }] })
  cat.columns = [
    { header: 'البند', key: 'n', width: 24 },
    { header: 'العدد', key: 'c', width: 10 },
    { header: 'المبلغ', key: 'a', width: 16, style: { numFmt: moneyFmt } }
  ]
  for (const c of d.categories) cat.addRow({ n: c.name, c: c.count, a: money(c.amount) })
  head(cat)

  const tx = wb.addWorksheet('المعاملات', { views: [{ rightToLeft: true }] })
  tx.columns = [
    { header: 'التاريخ', key: 'd', width: 12 },
    { header: 'النوع', key: 't', width: 12 },
    { header: 'رقم المستند', key: 'no', width: 12 },
    { header: 'البيان', key: 'desc', width: 50 },
    { header: 'المبلغ', key: 'a', width: 14, style: { numFmt: moneyFmt } },
    { header: 'التكلفة', key: 'c', width: 14, style: { numFmt: moneyFmt } },
    { header: 'الربح', key: 'p', width: 14, style: { numFmt: moneyFmt } }
  ]
  for (const t of d.transactions)
    tx.addRow({ d: t.business_date, t: TX_TYPE[t.type] ?? t.type, no: t.doc_no, desc: t.description, a: money(t.amount), c: money(t.cost), p: money(t.profit) })
  head(tx)

  await wb.xlsx.writeFile(path)
}

const esc = (s: string | null | undefined) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

export function reportHtml(d: ReportData): string {
  const s = d.summary
  const rows = summaryRows(s)
    .map(([k, v]) => `<tr><td>${esc(k)}</td><td class="n">${typeof v === 'number' && !k.startsWith('عدد') ? formatEGP(v) : esc(String(v))}</td></tr>`)
    .join('')
  const series = d.series
    .filter((p) => p.totalRevenue || p.expenses || p.netProfit)
    .map(
      (p) =>
        `<tr><td>${p.bucket}</td><td class="n">${egpPlain(p.salesRevenue)}</td><td class="n">${egpPlain(p.salesProfit)}</td><td class="n">${egpPlain(p.tailoringRevenue)}</td><td class="n">${egpPlain(p.tailoringProfit)}</td><td class="n">${egpPlain(p.expenses)}</td><td class="n b">${egpPlain(p.netProfit)}</td></tr>`
    )
    .join('')
  const fabrics = d.fabrics
    .map(
      (f) =>
        `<tr><td>${esc(f.sku)}</td><td>${esc(f.name)}</td><td class="n">${formatMeters(f.sold_qty)}</td><td class="n">${egpPlain(f.revenue)}</td><td class="n">${egpPlain(f.cost)}</td><td class="n">${egpPlain(f.profit)}</td><td class="n">${formatMeters(f.tailoring_qty)}</td></tr>`
    )
    .join('')
  const cats = d.categories.map((c) => `<tr><td>${esc(c.name)}</td><td class="n">${c.count}</td><td class="n">${egpPlain(c.amount)}</td></tr>`).join('')
  const tx = d.transactions
    .map(
      (t) =>
        `<tr><td>${t.business_date}</td><td>${esc(TX_TYPE[t.type])}</td><td>${esc(t.doc_no)}</td><td>${esc(t.description)}</td><td class="n">${egpPlain(t.amount)}</td><td class="n">${egpPlain(t.profit)}</td></tr>`
    )
    .join('')
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>
    body{font-family:"Segoe UI",Tahoma,Arial,sans-serif;color:#1d2433;font-size:11px;margin:0}
    h1{font-size:18px;margin:0 0 2px} h2{font-size:13px;margin:18px 0 6px;color:#1f3a5f;border-bottom:2px solid #1f3a5f;padding-bottom:3px}
    .sub{color:#667085;margin-bottom:10px}
    table{width:100%;border-collapse:collapse;margin-bottom:6px} th,td{border:1px solid #d0d5dd;padding:4px 6px;text-align:right}
    th{background:#eef2f7} .n{text-align:left;direction:ltr;font-variant-numeric:tabular-nums;white-space:nowrap} .b{font-weight:700}
    .kpis{display:flex;gap:8px;margin:10px 0} .kpi{flex:1;border:1px solid #d0d5dd;border-radius:6px;padding:8px}
    .kpi .l{color:#667085;font-size:10px} .kpi .v{font-size:15px;font-weight:700;direction:ltr;text-align:right}
    tr{page-break-inside:avoid}
  </style></head><body>
  <h1>${esc(d.shopName)} — ${esc(d.input.title)}</h1>
  <div class="sub">الفترة من ${formatDateAr(d.input.from)} إلى ${formatDateAr(d.input.to)} — تاريخ الطباعة ${formatDateAr(new Date().toISOString().slice(0, 10))}</div>
  <div class="kpis">
    <div class="kpi"><div class="l">إجمالي الإيرادات</div><div class="v">${formatEGP(s.totalRevenue)}</div></div>
    <div class="kpi"><div class="l">ربح بيع القماش</div><div class="v">${formatEGP(s.salesProfit)}</div></div>
    <div class="kpi"><div class="l">ربح التفصيل</div><div class="v">${formatEGP(s.tailoringProfit)}</div></div>
    <div class="kpi"><div class="l">المصروفات</div><div class="v">${formatEGP(s.expenses)}</div></div>
    <div class="kpi"><div class="l">صافي الربح</div><div class="v">${formatEGP(s.netProfit)}</div></div>
  </div>
  <h2>الملخص المالي</h2><table>${rows}</table>
  ${series ? `<h2>حسب الفترة</h2><table><tr><th>الفترة</th><th>إيراد القماش</th><th>ربح القماش</th><th>إيراد التفصيل</th><th>ربح التفصيل</th><th>المصروفات</th><th>صافي الربح</th></tr>${series}</table>` : ''}
  ${fabrics ? `<h2>أداء الأقمشة</h2><table><tr><th>الكود</th><th>القماش</th><th>مباع</th><th>الإيراد</th><th>التكلفة</th><th>الربح</th><th>للتفصيل</th></tr>${fabrics}</table>` : ''}
  ${cats ? `<h2>المصروفات حسب البند</h2><table><tr><th>البند</th><th>العدد</th><th>المبلغ</th></tr>${cats}</table>` : ''}
  ${tx ? `<h2>المعاملات (${d.transactions.length})</h2><table><tr><th>التاريخ</th><th>النوع</th><th>المستند</th><th>البيان</th><th>المبلغ</th><th>الربح</th></tr>${tx}</table>` : ''}
  </body></html>`
}

export async function exportPdf(d: ReportData, path: string): Promise<void> {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true, javascript: false } })
  try {
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(reportHtml(d)))
    const pdf = await win.webContents.printToPDF({
      pageSize: 'A4',
      printBackground: true,
      margins: { top: 0.5, bottom: 0.5, left: 0.4, right: 0.4 },
      displayHeaderFooter: true,
      headerTemplate: '<span></span>',
      footerTemplate: '<div style="font-size:8px;width:100%;text-align:center;color:#888"><span class="pageNumber"></span> / <span class="totalPages"></span></div>'
    })
    await writeFile(path, pdf)
  } finally {
    win.destroy()
  }
}
