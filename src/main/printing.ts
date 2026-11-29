import { BrowserWindow } from 'electron'
import { formatDateAr } from '@shared/dates'
import { egpPlain, formatEGP, formatMeters } from '@shared/money'
import type { Sale } from '@shared/types'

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
