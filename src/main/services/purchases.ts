import { ListFilterInput, PurchaseInput, ReverseInput } from '@shared/contracts'
import { lineAmount } from '@shared/money'
import type { Paged, Purchase, PurchaseLine } from '@shared/types'
import { AppError, type Database } from '../db/sqlserver'
import { audit, lockFabric, moveStock } from '../accounting/stock'
import { pageClause } from './common'
import { insertRow } from '../sync/context'

const HEADER = `
  SELECT p.id, p.purchase_no, p.supplier_id, s.name AS supplier_name, CONVERT(CHAR(10), p.business_date, 23) AS business_date,
         CONVERT(VARCHAR(19), p.created_at, 120) AS created_at, p.total_qty, p.total, p.reversal_of_id, p.reversed_by_id,
         p.reversal_reason, p.notes
    FROM dbo.purchases p LEFT JOIN dbo.suppliers s ON s.id = p.supplier_id`

/** Fabric purchases add stock at cost. They are NOT expenses: cost reaches profit only when fabric is sold/used. */
export class PurchaseService {
  constructor(private db: Database) {}

  async create(input: PurchaseInput): Promise<Purchase> {
    const d = PurchaseInput.parse(input)
    const id = await this.db.tx(async (q) => {
      const lines = d.lines.map((l) => ({ ...l, total: lineAmount(l.qty, l.unitCost) }))
      const total = lines.reduce((a, l) => a + l.total, 0)
      const totalQty = lines.reduce((a, l) => a + l.qty, 0)
      const pid = await insertRow(q, 'purchases', { supplier_id: d.supplierId ?? null, business_date: d.date, total_qty: totalQty, total, notes: d.notes })
      for (const l of lines) {
        const f = await lockFabric(q, l.fabricId)
        if (f.is_archived) throw new AppError(`الصنف "${f.name}" مؤرشف`)
        await insertRow(q, 'purchase_lines', { purchase_id: pid, fabric_id: l.fabricId, qty: l.qty, unit_cost: l.unitCost, line_total: l.total })
        await moveStock(q, { fabricId: l.fabricId, kind: 'PURCHASE', qtyDelta: l.qty, valueDelta: l.total, date: d.date, refType: 'PURCHASE', refId: pid })
        await q.exec('UPDATE dbo.fabrics SET last_purchase_cost=@c WHERE id=@f', { c: l.unitCost, f: l.fabricId })
      }
      await audit(q, 'CREATE', 'purchase', pid, d)
      return pid
    })
    return this.get(id)
  }

  /** Cancels a purchase (e.g. returned to supplier): removes the same meters at their original cost. */
  async reverse(input: ReverseInput): Promise<Purchase> {
    const d = ReverseInput.parse(input)
    const revId = await this.db.tx(async (q) => {
      const p = await q.one<{ id: number; reversal_of_id: number | null; reversed_by_id: number | null; supplier_id: number | null; total: number; total_qty: number }>(
        'SELECT id, reversal_of_id, reversed_by_id, supplier_id, total, total_qty FROM dbo.purchases WITH (UPDLOCK) WHERE id=@id',
        { id: d.id }
      )
      if (!p) throw new AppError('فاتورة الشراء غير موجودة')
      if (p.reversal_of_id) throw new AppError('هذه فاتورة إلغاء ولا يمكن إلغاؤها')
      if (p.reversed_by_id) throw new AppError('تم إلغاء هذه الفاتورة من قبل')
      const lines = await q.query<{ fabric_id: number; qty: number; unit_cost: number; line_total: number }>(
        'SELECT fabric_id, qty, unit_cost, line_total FROM dbo.purchase_lines WHERE purchase_id=@id',
        { id: d.id }
      )
      const rid = await insertRow(q, 'purchases', {
        supplier_id: p.supplier_id,
        business_date: d.date,
        total_qty: -p.total_qty,
        total: -p.total,
        reversal_of_id: d.id,
        reversal_reason: d.reason,
        notes: `إلغاء فاتورة شراء`
      })
      for (const l of lines) {
        const res = await moveStock(q, {
          fabricId: l.fabric_id,
          kind: 'PURCHASE_REVERSAL',
          qtyDelta: -l.qty,
          valueDelta: l.line_total,
          date: d.date,
          refType: 'PURCHASE',
          refId: rid,
          note: d.reason
        })
        await insertRow(q, 'purchase_lines', { purchase_id: rid, fabric_id: l.fabric_id, qty: -l.qty, unit_cost: l.unit_cost, line_total: -res.value })
      }
      await q.exec('UPDATE dbo.purchases SET reversed_by_id=@r WHERE id=@id', { r: rid, id: d.id })
      await audit(q, 'REVERSE', 'purchase', d.id, d)
      return rid
    })
    return this.get(revId)
  }

  async get(id: number): Promise<Purchase> {
    const p = await this.db.one<Purchase>(`${HEADER} WHERE p.id=@id`, { id })
    if (!p) throw new AppError('فاتورة الشراء غير موجودة')
    p.lines = await this.db.query<PurchaseLine>(
      `SELECT l.id, l.fabric_id, f.name AS fabric_name, f.sku, l.qty, l.unit_cost, l.line_total
         FROM dbo.purchase_lines l JOIN dbo.fabrics f ON f.id = l.fabric_id WHERE l.purchase_id=@id ORDER BY l.id`,
      { id }
    )
    return p
  }

  async list(input: ListFilterInput): Promise<Paged<Purchase>> {
    const f = ListFilterInput.parse(input)
    const where: string[] = []
    if (f.from) where.push('p.business_date >= @from')
    if (f.to) where.push('p.business_date <= @to')
    if (f.fabricId) where.push('EXISTS (SELECT 1 FROM dbo.purchase_lines l WHERE l.purchase_id = p.id AND l.fabric_id = @fid)')
    if (f.search) where.push('(p.purchase_no LIKE @s OR s.name LIKE @s OR p.notes LIKE @s)')
    const w = where.length ? 'WHERE ' + where.join(' AND ') : ''
    const params = { from: f.from ?? null, to: f.to ?? null, fid: f.fabricId ?? null, s: f.search ? `%${f.search}%` : null, ...pageClause(f.page, f.pageSize) }
    const [rows, total] = await this.db.multi(
      `${HEADER} ${w} ORDER BY p.id DESC OFFSET @off ROWS FETCH NEXT @ps ROWS ONLY;
       SELECT COUNT(*) AS n FROM dbo.purchases p LEFT JOIN dbo.suppliers s ON s.id = p.supplier_id ${w};`,
      params
    )
    return { rows: rows as unknown as Purchase[], total: (total[0] as { n: number }).n, page: f.page, pageSize: f.pageSize }
  }
}
