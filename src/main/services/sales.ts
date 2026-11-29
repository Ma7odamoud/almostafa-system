import { ListFilterInput, ReverseInput, SaleInput } from '@shared/contracts'
import { lineAmount, perMeter, wacIssueCost } from '@shared/money'
import type { Paged, Sale, SaleLine } from '@shared/types'
import { AppError, type Database } from '../db/sqlserver'
import { audit, lockFabric, moveStock } from '../accounting/stock'
import { ensureCustomer, pageClause } from './common'

const HEADER = `
  SELECT s.id, s.invoice_no, s.customer_id, COALESCE(s.customer_name, c.name) AS customer_name,
         COALESCE(s.customer_phone, c.phone) AS customer_phone,
         CONVERT(CHAR(10), s.business_date, 23) AS business_date, CONVERT(VARCHAR(19), s.created_at, 120) AS created_at,
         s.total_qty, s.revenue, s.cost, s.profit, s.reversal_of_id, ro.invoice_no AS reversal_of_no,
         s.reversed_by_id, rb.invoice_no AS reversed_by_no, s.reversal_reason, s.notes,
         STUFF((SELECT N'، ' + f.name FROM dbo.sale_lines l JOIN dbo.fabrics f ON f.id = l.fabric_id
                 WHERE l.sale_id = s.id FOR XML PATH(''), TYPE).value('.', 'NVARCHAR(MAX)'), 1, 2, '') AS fabric_names
    FROM dbo.sales s
    LEFT JOIN dbo.customers c ON c.id = s.customer_id
    LEFT JOIN dbo.sales ro ON ro.id = s.reversal_of_id
    LEFT JOIN dbo.sales rb ON rb.id = s.reversed_by_id`

/**
 * Fabric sale: revenue = qty × actual price; cost = weighted-average cost at the moment of sale
 * (snapshotted on the line); gross profit = revenue − cost.
 */
export class SalesService {
  constructor(private db: Database) {}

  async create(input: SaleInput): Promise<Sale> {
    const d = SaleInput.parse(input)
    const id = await this.db.tx(async (q) => {
      const customerId = await ensureCustomer(q, d.customerId, d.customerName, d.customerPhone)

      // 1) lock every fabric and price each line at weighted-average cost (simulating the pool so
      //    several lines of the same fabric are costed in sequence)
      const pools = new Map<number, { qty: number; value: number; reserved: number; name: string }>()
      const priced: { fabricId: number; qty: number; unitPrice: number; revenue: number; cost: number }[] = []
      for (const l of d.lines) {
        let p = pools.get(l.fabricId)
        if (!p) {
          const f = await lockFabric(q, l.fabricId)
          if (f.is_archived) throw new AppError(`الصنف "${f.name}" مؤرشف ولا يمكن البيع منه`)
          p = { qty: f.stock_qty, value: f.stock_value, reserved: f.reserved_qty, name: f.name }
          pools.set(l.fabricId, p)
        }
        const available = p.qty - p.reserved
        if (l.qty > available) {
          throw new AppError(`الكمية غير كافية من "${p.name}": المتاح ${(available / 100).toFixed(2)} م والمطلوب ${(l.qty / 100).toFixed(2)} م`)
        }
        const cost = wacIssueCost(p.qty, p.value, l.qty)
        p.qty -= l.qty
        p.value -= cost
        priced.push({ ...l, revenue: lineAmount(l.qty, l.unitPrice), cost })
      }
      const revenue = priced.reduce((a, l) => a + l.revenue, 0)
      const cost = priced.reduce((a, l) => a + l.cost, 0)
      const totalQty = priced.reduce((a, l) => a + l.qty, 0)

      // 2) header with final totals (written exactly once)
      const h = await q.one<{ id: number }>(
        `INSERT INTO dbo.sales(customer_id, customer_name, customer_phone, business_date, total_qty, revenue, cost, profit, notes)
         OUTPUT inserted.id VALUES (@c, @cn, @cp, @d, @tq, @r, @co, @p, @n)`,
        { c: customerId, cn: d.customerName, cp: d.customerPhone, d: d.date, tq: totalQty, r: revenue, co: cost, p: revenue - cost, n: d.notes }
      )
      const saleId = h!.id

      // 3) lines + stock movements (the ledger recomputes the same cost; any mismatch aborts everything)
      for (const l of priced) {
        const res = await moveStock(q, { fabricId: l.fabricId, kind: 'SALE', qtyDelta: -l.qty, date: d.date, refType: 'SALE', refId: saleId })
        if (res.value !== l.cost) throw new AppError('خطأ داخلي في حساب التكلفة — تم إلغاء العملية')
        await q.exec(
          `INSERT INTO dbo.sale_lines(sale_id, fabric_id, qty, unit_price, unit_cost, revenue, cost, profit)
           VALUES (@s, @f, @q, @p, @uc, @r, @c, @pr)`,
          { s: saleId, f: l.fabricId, q: l.qty, p: l.unitPrice, uc: perMeter(l.cost, l.qty), r: l.revenue, c: l.cost, pr: l.revenue - l.cost }
        )
      }
      await audit(q, 'CREATE', 'sale', saleId, d)
      return saleId
    })
    return this.get(id)
  }

  /**
   * Correction by reversal: a mirror invoice with negative lines dated on the correction day; fabric goes
   * back to stock at the ORIGINAL cost. The original day's report is never changed.
   */
  async reverse(input: ReverseInput): Promise<Sale> {
    const d = ReverseInput.parse(input)
    const revId = await this.db.tx(async (q) => {
      const s = await q.one<{ id: number; reversal_of_id: number | null; reversed_by_id: number | null; customer_id: number | null; customer_name: string | null; customer_phone: string | null; total_qty: number; revenue: number; cost: number; invoice_no: string; business_date: string }>(
        `SELECT id, reversal_of_id, reversed_by_id, customer_id, customer_name, customer_phone, total_qty, revenue, cost, invoice_no,
                CONVERT(CHAR(10), business_date, 23) AS business_date
           FROM dbo.sales WITH (UPDLOCK) WHERE id=@id`,
        { id: d.id }
      )
      if (!s) throw new AppError('الفاتورة غير موجودة')
      if (s.reversal_of_id) throw new AppError('هذه فاتورة إلغاء ولا يمكن إلغاؤها')
      if (s.reversed_by_id) throw new AppError('تم إلغاء هذه الفاتورة من قبل')
      if (d.date < s.business_date) throw new AppError('تاريخ الإلغاء لا يمكن أن يكون قبل تاريخ الفاتورة')
      const r = await q.one<{ id: number }>(
        `INSERT INTO dbo.sales(customer_id, customer_name, customer_phone, business_date, total_qty, revenue, cost, profit, reversal_of_id, reversal_reason, notes)
         OUTPUT inserted.id VALUES (@c, @cn, @cp, @d, @tq, @r, @co, @p, @rev, @reason, @n)`,
        {
          c: s.customer_id,
          cn: s.customer_name,
          cp: s.customer_phone,
          d: d.date,
          tq: -s.total_qty,
          r: -s.revenue,
          co: -s.cost,
          p: -(s.revenue - s.cost),
          rev: s.id,
          reason: d.reason,
          n: `إلغاء الفاتورة ${s.invoice_no}`
        }
      )
      const rid = r!.id
      const lines = await q.query<{ fabric_id: number; qty: number; unit_price: number; unit_cost: number; revenue: number; cost: number }>(
        'SELECT fabric_id, qty, unit_price, unit_cost, revenue, cost FROM dbo.sale_lines WHERE sale_id=@id ORDER BY id',
        { id: s.id }
      )
      for (const l of lines) {
        await moveStock(q, { fabricId: l.fabric_id, kind: 'SALE_REVERSAL', qtyDelta: l.qty, valueDelta: l.cost, date: d.date, refType: 'SALE', refId: rid, note: d.reason })
        await q.exec(
          `INSERT INTO dbo.sale_lines(sale_id, fabric_id, qty, unit_price, unit_cost, revenue, cost, profit) VALUES (@s, @f, @q, @p, @uc, @r, @c, @pr)`,
          { s: rid, f: l.fabric_id, q: -l.qty, p: l.unit_price, uc: l.unit_cost, r: -l.revenue, c: -l.cost, pr: -(l.revenue - l.cost) }
        )
      }
      await q.exec('UPDATE dbo.sales SET reversed_by_id=@r WHERE id=@id', { r: rid, id: s.id })
      await audit(q, 'REVERSE', 'sale', s.id, d)
      return rid
    })
    return this.get(revId)
  }

  async get(id: number): Promise<Sale> {
    const s = await this.db.one<Sale>(`${HEADER} WHERE s.id=@id`, { id })
    if (!s) throw new AppError('الفاتورة غير موجودة')
    s.lines = await this.db.query<SaleLine>(
      `SELECT l.id, l.fabric_id, f.name AS fabric_name, f.sku, t.name AS type_name, l.qty, l.unit_price, l.unit_cost, l.revenue, l.cost, l.profit
         FROM dbo.sale_lines l JOIN dbo.fabrics f ON f.id = l.fabric_id LEFT JOIN dbo.fabric_types t ON t.id = f.type_id
        WHERE l.sale_id=@id ORDER BY l.id`,
      { id }
    )
    return s
  }

  async list(input: ListFilterInput): Promise<Paged<Sale> & { totals: { revenue: number; cost: number; profit: number; qty: number } }> {
    const f = ListFilterInput.parse(input)
    const where: string[] = []
    if (f.from) where.push('s.business_date >= @from')
    if (f.to) where.push('s.business_date <= @to')
    if (f.fabricId) where.push('EXISTS (SELECT 1 FROM dbo.sale_lines l WHERE l.sale_id = s.id AND l.fabric_id = @fid)')
    if (f.typeId) where.push('EXISTS (SELECT 1 FROM dbo.sale_lines l JOIN dbo.fabrics fb ON fb.id = l.fabric_id WHERE l.sale_id = s.id AND fb.type_id = @tid)')
    if (f.search) where.push('(s.invoice_no LIKE @s OR s.customer_name LIKE @s OR s.customer_phone LIKE @s OR c.name LIKE @s OR s.notes LIKE @s)')
    const w = where.length ? 'WHERE ' + where.join(' AND ') : ''
    const params = {
      from: f.from ?? null,
      to: f.to ?? null,
      fid: f.fabricId ?? null,
      tid: f.typeId ?? null,
      s: f.search ? `%${f.search}%` : null,
      ...pageClause(f.page, f.pageSize)
    }
    const [rows, total] = await this.db.multi(
      `${HEADER} ${w} ORDER BY s.id DESC OFFSET @off ROWS FETCH NEXT @ps ROWS ONLY;
       SELECT COUNT(*) AS n, ISNULL(SUM(s.revenue),0) AS revenue, ISNULL(SUM(s.cost),0) AS cost, ISNULL(SUM(s.profit),0) AS profit,
              ISNULL(SUM(s.total_qty),0) AS qty
         FROM dbo.sales s LEFT JOIN dbo.customers c ON c.id = s.customer_id ${w};`,
      params
    )
    const t = total[0] as { n: number; revenue: number; cost: number; profit: number; qty: number }
    return {
      rows: rows as unknown as Sale[],
      total: t.n,
      page: f.page,
      pageSize: f.pageSize,
      totals: { revenue: t.revenue, cost: t.cost, profit: t.profit, qty: t.qty }
    }
  }
}
