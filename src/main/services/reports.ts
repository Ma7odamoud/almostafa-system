import { DateRangeInput, SeriesInput, TransactionsInput } from '@shared/contracts'
import { addDays, parseISO, toISODate, today, startOfMonth, endOfMonth } from '@shared/dates'
import type {
  CategoryTotal,
  FabricPerformance,
  FabricRankingRow,
  FinancialSummary,
  InventorySnapshot,
  Paged,
  SeriesPoint,
  TailoringPerformance,
  TransactionRow
} from '@shared/types'
import type { Database } from '../db/sqlserver'

/**
 * THE accounting definition of profit. Every screen, report and export calls these functions;
 * nothing recomputes profit elsewhere. All figures come from stored transaction snapshots
 * (never from current product prices), so any past period is reproducible.
 *
 *   Fabric gross profit  = Σ sales.revenue − Σ sales.cost            (reversals are negative rows)
 *   Tailoring profit     = Σ tailoring_entries.profit                 (recognition + adjustments + cancel losses)
 *   Expenses             = Σ expenses.amount                          (operating only)
 *   Inventory adjustments= Σ ADJUSTMENT movements value               (count corrections; usually 0)
 *   Net profit           = fabric gross profit + tailoring profit − expenses + inventory adjustments
 */
export class ReportService {
  constructor(
    private db: Database,
    private weekStart: () => number
  ) {}

  async summary(input: { from: string; to: string }): Promise<FinancialSummary> {
    const { from, to } = DateRangeInput.parse(input)
    const r = await this.db.one<Record<string, number>>(
      `SELECT s.cnt AS salesCount, s.qty AS salesQty, s.rev AS salesRevenue, s.cost AS salesCost, s.profit AS salesProfit,
              t.cnt AS tailoringCount, t.rev AS tailoringRevenue, t.fc AS tailoringFabricCost, t.tc AS tailoringCost, t.profit AS tailoringProfit,
              tq.qty AS tailoringFabricQty,
              e.cnt AS expensesCount, e.amount AS expenses,
              a.v AS inventoryAdjustments, p.total AS purchasesTotal, pay.amount AS customerPayments
         FROM (SELECT ISNULL(SUM(CASE WHEN reversal_of_id IS NULL THEN 1 ELSE -1 END), 0) AS cnt, ISNULL(SUM(total_qty), 0) AS qty,
                      ISNULL(SUM(revenue), 0) AS rev, ISNULL(SUM(cost), 0) AS cost, ISNULL(SUM(profit), 0) AS profit
                 FROM dbo.sales WHERE business_date BETWEEN @f AND @t) s
        CROSS JOIN (SELECT ISNULL(SUM(CASE WHEN kind = 'RECOGNITION' THEN 1 ELSE 0 END), 0) AS cnt, ISNULL(SUM(revenue), 0) AS rev,
                           ISNULL(SUM(fabric_cost), 0) AS fc, ISNULL(SUM(tailoring_cost), 0) AS tc, ISNULL(SUM(profit), 0) AS profit
                      FROM dbo.tailoring_entries WHERE business_date BETWEEN @f AND @t) t
        CROSS JOIN (SELECT ISNULL(SUM(l.qty), 0) AS qty FROM dbo.tailoring_entries te
                      JOIN dbo.tailoring_fabric_lines l ON l.order_id = te.order_id AND l.state = 'CONSUMED'
                     WHERE te.kind = 'RECOGNITION' AND te.business_date BETWEEN @f AND @t) tq
        CROSS JOIN (SELECT ISNULL(SUM(CASE WHEN reversal_of_id IS NULL THEN 1 ELSE -1 END), 0) AS cnt, ISNULL(SUM(amount), 0) AS amount
                      FROM dbo.expenses WHERE business_date BETWEEN @f AND @t) e
        CROSS JOIN (SELECT ISNULL(SUM(value_delta), 0) AS v FROM dbo.stock_movements WHERE kind = 'ADJUSTMENT' AND business_date BETWEEN @f AND @t) a
        CROSS JOIN (SELECT ISNULL(SUM(total), 0) AS total FROM dbo.purchases WHERE business_date BETWEEN @f AND @t) p
        CROSS JOIN (SELECT ISNULL(SUM(amount), 0) AS amount FROM dbo.tailoring_payments WHERE business_date BETWEEN @f AND @t) pay`,
      { f: from, t: to }
    )
    return buildSummary(from, to, r!)
  }

  /** Deposits and remaining balances across ALL open/unsettled tailoring orders (including orders with paid = 0). */
  async pendingDeposits(): Promise<{
    amount: number
    remaining: number
    orderCount: number
    depositOrderCount: number
    undatedCount: number
    undatedRemaining: number
  }> {
    const r = await this.db.one<{
      amount: number
      remaining: number
      orderCount: number
      depositOrderCount: number
      undatedCount: number
      undatedRemaining: number
    }>(
      `SELECT ISNULL(SUM(o.paid), 0) AS amount,
              ISNULL(SUM(CASE WHEN o.remaining > 0 THEN o.remaining ELSE 0 END), 0) AS remaining,
              COUNT(*) AS orderCount,
              ISNULL(SUM(CASE WHEN o.paid > 0 THEN 1 ELSE 0 END), 0) AS depositOrderCount,
              ISNULL(SUM(CASE WHEN t.due_date IS NULL THEN 1 ELSE 0 END), 0) AS undatedCount,
              ISNULL(SUM(CASE WHEN t.due_date IS NULL AND o.remaining > 0 THEN o.remaining ELSE 0 END), 0) AS undatedRemaining
         FROM dbo.v_app_orders o
         JOIN dbo.tailoring_orders t ON t.id = o.id
        WHERE o.status <> 'CANCELLED'
          AND NOT (o.status IN ('COMPLETED', 'DELIVERED') AND o.remaining <= 0)`
    )
    return r ?? { amount: 0, remaining: 0, orderCount: 0, depositOrderCount: 0, undatedCount: 0, undatedRemaining: 0 }
  }

  private bucketExpr(bucket: 'day' | 'week' | 'month' | 'year'): string {
    switch (bucket) {
      case 'day':
        return 'd'
      case 'week': {
        // 1900-01-07 was a Sunday; shift to the configured first weekday (6 = Saturday)
        const ref = `DATEADD(day, ${this.weekStart()}, CAST('19000107' AS DATE))`
        return `DATEADD(day, -((DATEDIFF(day, ${ref}, d) % 7 + 7) % 7), d)`
      }
      case 'month':
        return 'DATEFROMPARTS(YEAR(d), MONTH(d), 1)'
      case 'year':
        return 'DATEFROMPARTS(YEAR(d), 1, 1)'
    }
  }

  async series(input: { from: string; to: string; bucket: 'day' | 'week' | 'month' | 'year' }): Promise<SeriesPoint[]> {
    const { from, to, bucket } = SeriesInput.parse(input)
    const b = this.bucketExpr(bucket)
    const rows = await this.db.query<Omit<SeriesPoint, 'totalRevenue' | 'netProfit'>>(
      `WITH src AS (
         SELECT business_date AS d, revenue AS sr, profit AS sp, total_qty AS sq, 0 AS tr, 0 AS tp, 0 AS ex, 0 AS adj FROM dbo.sales WHERE business_date BETWEEN @f AND @t
         UNION ALL SELECT business_date, 0, 0, 0, revenue, profit, 0, 0 FROM dbo.tailoring_entries WHERE business_date BETWEEN @f AND @t
         UNION ALL SELECT business_date, 0, 0, 0, 0, 0, amount, 0 FROM dbo.expenses WHERE business_date BETWEEN @f AND @t
         UNION ALL SELECT business_date, 0, 0, 0, 0, 0, 0, value_delta FROM dbo.stock_movements WHERE kind = 'ADJUSTMENT' AND business_date BETWEEN @f AND @t)
       SELECT CONVERT(CHAR(10), ${b}, 23) AS bucket, SUM(sr) AS salesRevenue, SUM(sp) AS salesProfit, SUM(sq) AS salesQty,
              SUM(tr) AS tailoringRevenue, SUM(tp) AS tailoringProfit, SUM(ex) AS expenses, SUM(adj) AS inventoryAdjustments
         FROM src GROUP BY ${b} ORDER BY 1`,
      { f: from, t: to }
    )
    const byBucket = new Map(rows.map((r) => [r.bucket, r]))
    const out: SeriesPoint[] = []
    for (const key of bucketKeys(from, to, bucket, this.weekStart())) {
      const r = byBucket.get(key) ?? { bucket: key, salesRevenue: 0, salesProfit: 0, salesQty: 0, tailoringRevenue: 0, tailoringProfit: 0, expenses: 0, inventoryAdjustments: 0 }
      out.push({
        ...r,
        totalRevenue: r.salesRevenue + r.tailoringRevenue,
        netProfit: r.salesProfit + r.tailoringProfit - r.expenses + r.inventoryAdjustments
      })
    }
    return out
  }

  async fabricPerformance(input: { from: string; to: string; typeId?: number | null }): Promise<FabricPerformance[]> {
    const { from, to } = DateRangeInput.parse(input)
    return this.db.query<FabricPerformance>(
      `WITH sold AS (
         SELECT l.fabric_id, SUM(l.qty) AS qty, SUM(l.revenue) AS revenue, SUM(l.cost) AS cost, SUM(l.profit) AS profit
           FROM dbo.sale_lines l JOIN dbo.sales s ON s.id = l.sale_id
          WHERE s.business_date BETWEEN @f AND @t GROUP BY l.fabric_id),
       used AS (
         SELECT fabric_id, -SUM(qty_delta) AS qty, -SUM(value_delta) AS cost FROM dbo.stock_movements
          WHERE kind IN ('TAILORING_CONSUME','TAILORING_RETURN') AND business_date BETWEEN @f AND @t GROUP BY fabric_id)
       SELECT f.id AS fabric_id, f.sku, f.name, t.name AS type_name,
              ISNULL(s.qty, 0) AS sold_qty, ISNULL(s.revenue, 0) AS revenue, ISNULL(s.cost, 0) AS cost, ISNULL(s.profit, 0) AS profit,
              ISNULL(u.qty, 0) AS tailoring_qty, ISNULL(u.cost, 0) AS tailoring_cost,
              CASE WHEN ISNULL(s.revenue, 0) <> 0 THEN (s.profit * 10000) / s.revenue ELSE 0 END AS margin
         FROM dbo.fabrics f LEFT JOIN dbo.fabric_types t ON t.id = f.type_id
         LEFT JOIN sold s ON s.fabric_id = f.id LEFT JOIN used u ON u.fabric_id = f.id
        WHERE (s.fabric_id IS NOT NULL OR u.fabric_id IS NOT NULL) AND (@type IS NULL OR f.type_id = @type)
        ORDER BY ISNULL(s.profit, 0) DESC`,
      { f: from, t: to, type: input.typeId ?? null }
    )
  }

  /**
   * Ranked statistics of best-selling / most-used fabrics across both direct sales (`dbo.sales`)
   * and non-cancelled tailoring orders (`dbo.tailoring_fabric_lines`), with zero double counting.
   * Reversed sales are netted out via their negative reversal rows; cancelled tailoring orders are excluded.
   * Tailoring fabric revenue follows the same cost-valued convention used in Sales/Reports (`profit = 0` on fabric line).
   */
  async fabricStatistics(input?: { from?: string | null; to?: string | null }): Promise<FabricRankingRow[]> {
    const from = input?.from ? DateRangeInput.shape.from.parse(input.from) : null
    const to = input?.to ? DateRangeInput.shape.to.parse(input.to) : null
    if (from && to && from > to) throw new Error('تاريخ البداية بعد تاريخ النهاية')
    return this.db.query<FabricRankingRow>(
      `WITH sold AS (
         SELECT l.fabric_id,
                ISNULL(SUM(l.qty), 0) AS qty,
                ISNULL(SUM(l.revenue), 0) AS revenue,
                ISNULL(SUM(l.profit), 0) AS profit,
                COUNT(DISTINCT CASE WHEN s.reversal_of_id IS NULL AND s.reversed_by_id IS NULL THEN s.id END) AS ops
           FROM dbo.sale_lines l
           JOIN dbo.sales s ON s.id = l.sale_id
          WHERE (@f IS NULL OR s.business_date >= @f)
            AND (@t IS NULL OR s.business_date <= @t)
          GROUP BY l.fabric_id
       ),
       tail AS (
         SELECT l.fabric_id,
                ISNULL(SUM(l.qty), 0) AS qty,
                ISNULL(SUM(ISNULL(l.cost,
                  CASE WHEN f.stock_qty > 0
                       THEN CAST(ROUND(f.stock_value * 1.0 * l.qty / f.stock_qty, 0) AS BIGINT)
                       ELSE CAST(ROUND(l.qty * f.last_purchase_cost / 100.0, 0) AS BIGINT) END
                )), 0) AS cost,
                COUNT(DISTINCT o.id) AS ops
           FROM dbo.tailoring_fabric_lines l
           JOIN dbo.tailoring_orders o ON o.id = l.order_id
           JOIN dbo.fabrics f ON f.id = l.fabric_id
          WHERE o.status <> 'CANCELLED'
            AND l.state IN ('RESERVED', 'CONSUMED')
            AND (@f IS NULL OR o.order_date >= @f)
            AND (@t IS NULL OR o.order_date <= @t)
          GROUP BY l.fabric_id
       )
       SELECT f.id AS fabric_id,
              f.sku,
              f.name,
              t.name AS type_name,
              ISNULL(s.qty, 0) AS sold_qty,
              ISNULL(u.qty, 0) AS tailoring_qty,
              ISNULL(s.qty, 0) + ISNULL(u.qty, 0) AS total_qty,
              ISNULL(s.ops, 0) + ISNULL(u.ops, 0) AS operations_count,
              ISNULL(s.ops, 0) AS sale_ops,
              ISNULL(u.ops, 0) AS tailoring_ops,
              ISNULL(s.revenue, 0) + ISNULL(u.cost, 0) AS total_revenue,
              ISNULL(s.revenue, 0) AS sale_revenue,
              ISNULL(u.cost, 0) AS tailoring_cost,
              ISNULL(s.profit, 0) AS profit,
              f.stock_qty - f.reserved_qty AS remaining_stock,
              f.stock_qty,
              f.reserved_qty
         FROM dbo.fabrics f
         LEFT JOIN dbo.fabric_types t ON t.id = f.type_id
         LEFT JOIN sold s ON s.fabric_id = f.id
         LEFT JOIN tail u ON u.fabric_id = f.id
        WHERE (ISNULL(s.qty, 0) + ISNULL(u.qty, 0)) > 0
        ORDER BY (ISNULL(s.qty, 0) + ISNULL(u.qty, 0)) DESC, (ISNULL(s.revenue, 0) + ISNULL(u.cost, 0)) DESC`,
      { f: from, t: to }
    )
  }

  async expensesByCategory(input: { from: string; to: string }): Promise<CategoryTotal[]> {
    const { from, to } = DateRangeInput.parse(input)
    return this.db.query<CategoryTotal>(
      `SELECT c.id AS category_id, c.name, SUM(e.amount) AS amount, SUM(CASE WHEN e.reversal_of_id IS NULL THEN 1 ELSE -1 END) AS count
         FROM dbo.expenses e JOIN dbo.expense_categories c ON c.id = e.category_id
        WHERE e.business_date BETWEEN @f AND @t GROUP BY c.id, c.name HAVING SUM(e.amount) <> 0 ORDER BY SUM(e.amount) DESC`,
      { f: from, t: to }
    )
  }

  async tailoringPerformance(input: { from: string; to: string }): Promise<TailoringPerformance> {
    const { from, to } = DateRangeInput.parse(input)
    const r = await this.db.one<TailoringPerformance>(
      `SELECT ISNULL(SUM(CASE WHEN kind='RECOGNITION' THEN 1 ELSE 0 END), 0) AS recognizedCount,
              ISNULL(SUM(revenue), 0) AS revenue, ISNULL(SUM(fabric_cost), 0) AS fabricCost, ISNULL(SUM(tailoring_cost), 0) AS tailoringCost,
              ISNULL(SUM(profit), 0) AS profit,
              (SELECT COUNT(*) FROM dbo.tailoring_orders WHERE status IN ('PENDING','IN_PROGRESS')) AS openCount,
              (SELECT ISNULL(SUM(suit_price), 0) FROM dbo.tailoring_orders WHERE status IN ('PENDING','IN_PROGRESS')) AS openValue,
              (SELECT ISNULL(SUM(l.cost), 0) FROM dbo.tailoring_fabric_lines l JOIN dbo.tailoring_orders o ON o.id = l.order_id
                WHERE l.state = 'CONSUMED' AND o.status = 'IN_PROGRESS') AS wipFabricValue,
              (SELECT COUNT(*) FROM dbo.tailoring_orders WHERE status = 'CANCELLED' AND cancelled_date BETWEEN @f AND @t) AS cancelledCount
         FROM dbo.tailoring_entries WHERE business_date BETWEEN @f AND @t`,
      { f: from, t: to }
    )
    return { ...r!, avgProfit: r!.recognizedCount ? Math.round(r!.profit / r!.recognizedCount) : 0 }
  }

  async inventory(): Promise<InventorySnapshot> {
    const r = await this.db.one<InventorySnapshot>(
      `SELECT COUNT(*) AS fabricCount, ISNULL(SUM(stock_qty), 0) AS totalQty, ISNULL(SUM(stock_value), 0) AS totalValue,
              ISNULL(SUM(reserved_qty), 0) AS reservedQty,
              ISNULL(SUM(CASE WHEN low_stock_qty IS NOT NULL AND stock_qty - reserved_qty <= low_stock_qty THEN 1 ELSE 0 END), 0) AS lowStockCount,
              (SELECT ISNULL(SUM(l.cost), 0) FROM dbo.tailoring_fabric_lines l JOIN dbo.tailoring_orders o ON o.id = l.order_id
                WHERE l.state = 'CONSUMED' AND o.status = 'IN_PROGRESS') AS wipFabricValue
         FROM dbo.fabrics WHERE is_archived = 0 OR stock_qty > 0`
    )
    return r!
  }

  async compare(a: { from: string; to: string }, b: { from: string; to: string }): Promise<{ a: FinancialSummary; b: FinancialSummary }> {
    const [ra, rb] = await Promise.all([this.summary(a), this.summary(b)])
    return { a: ra, b: rb }
  }

  /** Unified, paged history of every financial record. */
  async transactions(input: TransactionsInput): Promise<Paged<TransactionRow>> {
    const f = TransactionsInput.parse(input)
    const types = f.types && f.types.length ? f.types : f.categoryId ? ['EXPENSE'] : ['SALE', 'TAILORING', 'EXPENSE', 'PURCHASE', 'ADJUSTMENT', 'PAYMENT']
    const range = (col: string) => `${f.from ? ` AND ${col} >= @from` : ''}${f.to ? ` AND ${col} <= @to` : ''}`
    const fabric = (exists: string) => (f.fabricId || f.typeId ? ` AND EXISTS (${exists})` : '')
    const fabricMatch = '(@fid IS NULL OR fx.id = @fid) AND (@tid IS NULL OR fx.type_id = @tid)'
    const branches: string[] = []
    if (types.includes('SALE'))
      branches.push(`SELECT 'SALE' AS type, CASE WHEN s.reversal_of_id IS NULL THEN 'SALE' ELSE 'SALE_REVERSAL' END AS sub_kind, s.id, s.id AS doc_id,
          s.invoice_no AS doc_no, s.business_date, s.created_at,
          CONCAT(CASE WHEN s.reversal_of_id IS NULL THEN N'بيع قماش' ELSE N'إلغاء بيع' END, N' — ',
                 (SELECT STRING_AGG(fx.name, N'، ') FROM dbo.sale_lines l JOIN dbo.fabrics fx ON fx.id = l.fabric_id WHERE l.sale_id = s.id),
                 CASE WHEN s.customer_name IS NOT NULL THEN N' — ' + s.customer_name ELSE N'' END) AS description,
          s.revenue AS amount, s.cost, s.profit, CAST(CASE WHEN s.reversal_of_id IS NULL THEN 0 ELSE 1 END AS BIT) AS is_reversal,
          CAST(CASE WHEN s.reversed_by_id IS NULL THEN 0 ELSE 1 END AS BIT) AS is_reversed
        FROM dbo.sales s WHERE 1=1 ${range('s.business_date')}
        ${fabric(`SELECT 1 FROM dbo.sale_lines l JOIN dbo.fabrics fx ON fx.id = l.fabric_id WHERE l.sale_id = s.id AND ${fabricMatch}`)}`)
    if (types.includes('TAILORING'))
      branches.push(`SELECT 'TAILORING', te.kind, te.id, o.id, o.order_no, te.business_date, te.created_at,
          CONCAT(CASE te.kind WHEN 'RECOGNITION' THEN N'تفصيل بدلة (اكتمال)' WHEN 'ADJUSTMENT' THEN N'تسوية طلب تفصيل' ELSE N'خسارة إلغاء طلب' END,
                 CASE WHEN o.customer_name IS NOT NULL THEN N' — ' + o.customer_name ELSE N'' END, CASE WHEN te.note IS NOT NULL AND te.kind <> 'RECOGNITION' THEN N' — ' + te.note ELSE N'' END),
          te.revenue, te.fabric_cost + te.tailoring_cost, te.profit, CAST(0 AS BIT), CAST(0 AS BIT)
        FROM dbo.tailoring_entries te JOIN dbo.tailoring_orders o ON o.id = te.order_id WHERE 1=1 ${range('te.business_date')}
        ${fabric(`SELECT 1 FROM dbo.tailoring_fabric_lines l JOIN dbo.fabrics fx ON fx.id = l.fabric_id WHERE l.order_id = o.id AND ${fabricMatch}`)}`)
    if (types.includes('EXPENSE') && !f.fabricId && !f.typeId)
      branches.push(`SELECT 'EXPENSE', CASE WHEN e.reversal_of_id IS NULL THEN 'EXPENSE' ELSE 'EXPENSE_REVERSAL' END, e.id, e.id, e.expense_no, e.business_date, e.created_at,
          CONCAT(c.name, N' — ', e.name), e.amount, e.amount, -e.amount,
          CAST(CASE WHEN e.reversal_of_id IS NULL THEN 0 ELSE 1 END AS BIT), CAST(CASE WHEN e.reversed_by_id IS NULL THEN 0 ELSE 1 END AS BIT)
        FROM dbo.expenses e JOIN dbo.expense_categories c ON c.id = e.category_id WHERE (@cat IS NULL OR e.category_id = @cat) ${range('e.business_date')}`)
    if (types.includes('PURCHASE'))
      branches.push(`SELECT 'PURCHASE', CASE WHEN p.reversal_of_id IS NULL THEN 'PURCHASE' ELSE 'PURCHASE_REVERSAL' END, p.id, p.id, p.purchase_no, p.business_date, p.created_at,
          CONCAT(CASE WHEN p.reversal_of_id IS NULL THEN N'شراء قماش' ELSE N'إلغاء شراء' END, N' — ',
                 (SELECT STRING_AGG(fx.name, N'، ') FROM dbo.purchase_lines l JOIN dbo.fabrics fx ON fx.id = l.fabric_id WHERE l.purchase_id = p.id)),
          p.total, 0, 0, CAST(CASE WHEN p.reversal_of_id IS NULL THEN 0 ELSE 1 END AS BIT), CAST(CASE WHEN p.reversed_by_id IS NULL THEN 0 ELSE 1 END AS BIT)
        FROM dbo.purchases p WHERE 1=1 ${range('p.business_date')}
        ${fabric(`SELECT 1 FROM dbo.purchase_lines l JOIN dbo.fabrics fx ON fx.id = l.fabric_id WHERE l.purchase_id = p.id AND ${fabricMatch}`)}`)
    if (types.includes('ADJUSTMENT'))
      branches.push(`SELECT 'ADJUSTMENT', 'ADJUSTMENT', CAST(m.id AS INT), m.fabric_id, fx.sku, m.business_date, m.created_at,
          CONCAT(N'تسوية جرد — ', fx.name, CASE WHEN m.note IS NOT NULL THEN N' — ' + m.note ELSE N'' END),
          m.value_delta, 0, m.value_delta, CAST(0 AS BIT), CAST(0 AS BIT)
        FROM dbo.stock_movements m JOIN dbo.fabrics fx ON fx.id = m.fabric_id WHERE m.kind = 'ADJUSTMENT' ${range('m.business_date')}
          ${f.fabricId || f.typeId ? ` AND ${fabricMatch}` : ''}`)
    if (types.includes('PAYMENT') && !f.fabricId && !f.typeId)
      branches.push(`SELECT 'PAYMENT', tp.kind, tp.id, o.id, o.order_no, tp.business_date, tp.created_at,
          CONCAT(CASE tp.kind WHEN 'DEPOSIT' THEN N'عربون' WHEN 'PAYMENT' THEN N'دفعة' ELSE N'رد مبلغ' END, N' — طلب ', o.order_no,
                 CASE WHEN o.customer_name IS NOT NULL THEN N' — ' + o.customer_name ELSE N'' END),
          tp.amount, 0, 0, CAST(0 AS BIT), CAST(0 AS BIT)
        FROM dbo.tailoring_payments tp JOIN dbo.tailoring_orders o ON o.id = tp.order_id WHERE 1=1 ${range('tp.business_date')}`)
    if (branches.length === 0) return { rows: [], total: 0, page: f.page, pageSize: f.pageSize }

    const search = f.search ? 'WHERE x.doc_no LIKE @s OR x.description LIKE @s' : ''
    const params = {
      from: f.from ?? null,
      to: f.to ?? null,
      fid: f.fabricId ?? null,
      tid: f.typeId ?? null,
      cat: f.categoryId ?? null,
      s: f.search ? `%${f.search}%` : null,
      off: (f.page - 1) * f.pageSize,
      ps: f.pageSize
    }
    const union = branches.join('\nUNION ALL\n')
    const [rows, total] = await this.db.multi(
      `SELECT x.type, x.sub_kind, x.id, x.doc_id, x.doc_no, CONVERT(CHAR(10), x.business_date, 23) AS business_date,
              CONVERT(VARCHAR(19), x.created_at, 120) AS created_at, x.description, x.amount, x.cost, x.profit, x.is_reversal, x.is_reversed
         FROM (${union}) x(type, sub_kind, id, doc_id, doc_no, business_date, created_at, description, amount, cost, profit, is_reversal, is_reversed) ${search}
        ORDER BY x.business_date DESC, x.created_at DESC, x.id DESC OFFSET @off ROWS FETCH NEXT @ps ROWS ONLY;
       SELECT COUNT(*) AS n FROM (${union}) x(type, sub_kind, id, doc_id, doc_no, business_date, created_at, description, amount, cost, profit, is_reversal, is_reversed) ${search};`,
      params
    )
    return { rows: rows as unknown as TransactionRow[], total: (total[0] as { n: number }).n, page: f.page, pageSize: f.pageSize }
  }

  /** Current month range helper for callers. */
  static monthOf(d = today()): { from: string; to: string } {
    return { from: startOfMonth(d), to: endOfMonth(d) }
  }
}

export function buildSummary(from: string, to: string, r: Record<string, number>): FinancialSummary {
  const s = {
    from,
    to,
    salesCount: r.salesCount,
    salesQty: r.salesQty,
    salesRevenue: r.salesRevenue,
    salesCost: r.salesCost,
    salesProfit: r.salesProfit,
    tailoringCount: r.tailoringCount,
    tailoringRevenue: r.tailoringRevenue,
    tailoringFabricCost: r.tailoringFabricCost,
    tailoringCost: r.tailoringCost,
    tailoringProfit: r.tailoringProfit,
    tailoringFabricQty: r.tailoringFabricQty,
    expensesCount: r.expensesCount,
    expenses: r.expenses,
    inventoryAdjustments: r.inventoryAdjustments,
    purchasesTotal: r.purchasesTotal,
    customerPayments: r.customerPayments
  }
  return {
    ...s,
    totalRevenue: s.salesRevenue + s.tailoringRevenue,
    netProfit: s.salesProfit + s.tailoringProfit - s.expenses + s.inventoryAdjustments
  }
}

function bucketKeys(from: string, to: string, bucket: 'day' | 'week' | 'month' | 'year', weekStart: number): string[] {
  const keys: string[] = []
  let cur: string
  if (bucket === 'day') cur = from
  else if (bucket === 'week') {
    const d = parseISO(from)
    d.setDate(d.getDate() - ((d.getDay() - weekStart + 7) % 7))
    cur = toISODate(d)
  } else if (bucket === 'month') cur = `${from.slice(0, 7)}-01`
  else cur = `${from.slice(0, 4)}-01-01`
  let guard = 0
  while (cur <= to && guard++ < 5000) {
    keys.push(cur)
    if (bucket === 'day') cur = addDays(cur, 1)
    else if (bucket === 'week') cur = addDays(cur, 7)
    else if (bucket === 'month') {
      const d = parseISO(cur)
      d.setMonth(d.getMonth() + 1)
      cur = toISODate(d)
    } else cur = `${Number(cur.slice(0, 4)) + 1}-01-01`
  }
  return keys
}
