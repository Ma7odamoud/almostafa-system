import { BrowserWindow } from 'electron'
import { formatDateAr } from '@shared/dates'
import { egpPlain, formatEGP, formatMeters } from '@shared/money'
import { LOWER_KEYS, MEASUREMENT_LABELS, UPPER_KEYS, parseMeasurements, type MeasurementKey } from '@shared/measurements'
import type { Customer, Sale } from '@shared/types'

export interface ShopInfo {
  name: string
  phone: string
  address: string
  footer: string
}

const esc = (s: string | null | undefined) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)

/** Customer invoice — prices and totals only (never cost or profit). Fits A4/A5 and 80 mm receipt printers. */
export function invoiceHtml(s: Sale, shop: ShopInfo): string {
  const isReturn = !!s.reversal_of_id
  const rows = (s.lines ?? [])
    .map(
      (l, i) => `<tr>
        <td class="c">${i + 1}</td>
        <td>${esc(l.fabric_name)}<div class="muted">${esc(l.sku)}</div></td>
        <td class="n">${formatMeters(Math.abs(l.qty))}</td>
        <td class="n">${egpPlain(l.unit_price)}</td>
        <td class="n">${egpPlain(Math.abs(l.revenue))}</td>
      </tr>`
    )
    .join('')
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>${esc(s.invoice_no)}</title><style>
    @page { margin: 8mm; }
    * { box-sizing: border-box; }
    body { font-family: "Segoe UI", Tahoma, Arial, sans-serif; color: #111; font-size: 12px; margin: 0; }
    .wrap { max-width: 720px; margin: 0 auto; }
    .head { text-align: center; border-bottom: 2px solid #111; padding-bottom: 8px; margin-bottom: 10px; }
    .shop { font-size: 20px; font-weight: 800; }
    .muted { color: #555; font-size: 10.5px; }
    .title { display: flex; justify-content: space-between; align-items: flex-end; margin: 8px 0; gap: 8px; flex-wrap: wrap; }
    .title h2 { margin: 0; font-size: 16px; }
    .meta { display: grid; grid-template-columns: 1fr 1fr; gap: 2px 16px; margin-bottom: 10px; }
    table { width: 100%; border-collapse: collapse; }
    th, td { border-bottom: 1px solid #ccc; padding: 5px 4px; text-align: right; vertical-align: top; }
    th { background: #eee; font-size: 11px; }
    .n { text-align: left; direction: ltr; white-space: nowrap; font-variant-numeric: tabular-nums; }
    .c { text-align: center; width: 24px; }
    .total { margin-top: 10px; display: flex; justify-content: space-between; font-size: 16px; font-weight: 800; border-top: 2px solid #111; padding-top: 8px; }
    .total .n { font-size: 18px; }
    .foot { margin-top: 18px; text-align: center; }
    .ret { color: #b00; }
  </style></head><body><div class="wrap">
    <div class="head">
      <div class="shop">${esc(shop.name)}</div>
      ${shop.address ? `<div class="muted">${esc(shop.address)}</div>` : ''}
      ${shop.phone ? `<div class="muted" dir="ltr">${esc(shop.phone)}</div>` : ''}
    </div>
    <div class="title">
      <h2 class="${isReturn ? 'ret' : ''}">${isReturn ? 'إشعار مرتجع / إلغاء فاتورة' : 'فاتورة بيع'}</h2>
      <div><b dir="ltr">${esc(s.invoice_no)}</b></div>
    </div>
    <div class="meta">
      <div>التاريخ: <b>${formatDateAr(s.business_date)}</b></div>
      <div>الوقت: <b dir="ltr">${esc(s.created_at.slice(11, 16))}</b></div>
      ${s.customer_name ? `<div>العميل: <b>${esc(s.customer_name)}</b></div>` : ''}
      ${s.customer_phone ? `<div>الموبايل: <b dir="ltr">${esc(s.customer_phone)}</b></div>` : ''}
      ${isReturn && s.reversal_of_no ? `<div>عن الفاتورة: <b dir="ltr">${esc(s.reversal_of_no)}</b></div>` : ''}
    </div>
    <table>
      <thead><tr><th class="c">#</th><th>الصنف</th><th class="n">الكمية</th><th class="n">سعر المتر</th><th class="n">الإجمالي</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <div class="total"><span>${isReturn ? 'إجمالي المرتجع' : 'الإجمالي'}</span><span class="n">${formatEGP(Math.abs(s.revenue))}</span></div>
    <div class="muted" style="margin-top:4px">إجمالي الكمية: <span dir="ltr">${formatMeters(Math.abs(s.total_qty))}</span></div>
    ${s.notes && !isReturn ? `<div style="margin-top:6px">ملاحظات: ${esc(s.notes)}</div>` : ''}
    <div class="foot">${esc(shop.footer || 'شكراً لتعاملكم معنا')}</div>
  </div></body></html>`
}

/** Opens the Windows print dialog (any printer, or "Microsoft Print to PDF"). */
export async function printHtml(html: string): Promise<boolean> {
  const win = new BrowserWindow({ show: false, webPreferences: { javascript: false } })
  try {
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
    return await new Promise<boolean>((resolve, reject) =>
      win.webContents.print({ silent: false, printBackground: true }, (ok, reason) => {
        if (ok || reason === 'cancelled' || reason === 'Print job canceled') resolve(ok)
        else reject(new Error(`تعذرت الطباعة: ${reason}`))
      })
    )
  } finally {
    win.destroy()
  }
}

/** The customer's measurement slip (for the tailor): measurements, notes and tailor names. */
export function measurementSlipHtml(c: Customer, shop: Pick<ShopInfo, 'name' | 'phone'>, scope: 'both' | 'jacket' | 'trouser' = 'both'): string {
  const m = parseMeasurements(c.measurements)
  const group = (title: string, keys: readonly MeasurementKey[], notes: string | null, tailor: string | null) => `
    <div class="grp">
      <h3>${esc(title)}</h3>
      <table>${keys
        .map((k) => `<tr><th>${esc(MEASUREMENT_LABELS[k])}</th><td class="n">${esc(m[k] || '—')}</td></tr>`)
        .join('')}</table>
      ${notes ? `<div class="note">ملاحظات: ${esc(notes)}</div>` : ''}
      ${tailor ? `<div class="note">الترزي: ${esc(tailor)}</div>` : ''}
    </div>`
  const parts: string[] = []
  if (scope !== 'trouser') parts.push(group('الجاكيت', UPPER_KEYS, c.jacket_notes, c.jacket_tailor))
  if (scope !== 'jacket') parts.push(group('البنطلون', LOWER_KEYS, c.trouser_notes, c.trouser_tailor))
  return `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>${esc(c.name)}</title><style>
    @page { margin: 8mm; }
    * { box-sizing: border-box; }
    body { font-family: "Segoe UI", Tahoma, Arial, sans-serif; color: #111; font-size: 13px; margin: 0; background: #fff; }
    .wrap { max-width: 520px; margin: 0 auto; padding: 14px; }
    .head { text-align: center; border-bottom: 2px solid #111; padding-bottom: 6px; margin-bottom: 10px; }
    .shop { font-size: 20px; font-weight: 800; }
    .muted { color: #555; font-size: 11px; }
    .who { display: flex; justify-content: space-between; gap: 8px; margin-bottom: 10px; font-size: 14px; }
    .grids { display: grid; grid-template-columns: ${scope === 'both' ? '1fr 1fr' : '1fr'}; gap: 12px; }
    .grp h3 { margin: 0 0 6px; font-size: 15px; background: #eee; padding: 4px 8px; border-radius: 4px; }
    table { width: 100%; border-collapse: collapse; }
    th, td { border-bottom: 1px solid #ccc; padding: 5px 6px; text-align: right; }
    th { font-weight: 600; width: 55%; }
    .n { text-align: left; direction: ltr; font-weight: 800; font-size: 15px; }
    .note { margin-top: 6px; font-size: 12px; }
    .foot { margin-top: 12px; font-size: 12px; }
  </style></head><body><div class="wrap">
    <div class="head">
      <div class="shop">${esc(shop.name)}</div>
      ${shop.phone ? `<div class="muted" dir="ltr">${esc(shop.phone)}</div>` : ''}
      <div class="muted">ورقة مقاسات</div>
    </div>
    <div class="who"><b>${esc(c.name)}</b>${c.phone ? `<span dir="ltr">${esc(c.phone)}</span>` : ''}</div>
    <div class="grids">${parts.join('')}</div>
    ${c.shirt_tailor ? `<div class="foot">ترزي القميص: ${esc(c.shirt_tailor)}</div>` : ''}
    ${c.notes ? `<div class="foot">ملاحظات: ${esc(c.notes)}</div>` : ''}
    <div class="foot muted">${formatDateAr(new Date().toISOString().slice(0, 10))}</div>
  </div></body></html>`
}

/** Renders a page to a PNG picture (the slip "as an image" to send on WhatsApp). */
export async function htmlToPng(html: string, width = 560): Promise<Buffer> {
  const win = new BrowserWindow({ show: false, width, height: 800, useContentSize: true, webPreferences: { javascript: true, offscreen: true } })
  try {
    await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
    const height = Number(await win.webContents.executeJavaScript('document.documentElement.scrollHeight')) || 800
    win.setContentSize(width, Math.min(Math.max(height, 200), 4000))
    await new Promise((r) => setTimeout(r, 150))
    return (await win.webContents.capturePage()).toPNG()
  } finally {
    win.destroy()
  }
}
