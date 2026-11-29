import type { HealthIssue, HealthReport } from '@shared/types'
import type { Database } from '../db/sqlserver'

/** Verifies that cached balances reconcile with the ledgers and that accounting invariants hold. */
export class HealthService {
  constructor(private db: Database) {}

  async check(deep = false): Promise<HealthReport> {
    const issues: HealthIssue[] = []
    const [stock, reserved, sales, tailoring, consumed, stats] = await this.db.multi(
      `SELECT f.id, f.name, f.stock_qty, f.stock_value, ISNULL(m.q, 0) AS mq, ISNULL(m.v, 0) AS mv
         FROM dbo.fabrics f
         LEFT JOIN (SELECT fabric_id, SUM(qty_delta) AS q, SUM(value_delta) AS v FROM dbo.stock_movements GROUP BY fabric_id) m ON m.fabric_id = f.id
        WHERE f.stock_qty <> ISNULL(m.q, 0) OR f.stock_value <> ISNULL(m.v, 0);
       SELECT f.id, f.name, f.reserved_qty, ISNULL(r.q, 0) AS rq
         FROM dbo.fabrics f
         LEFT JOIN (SELECT l.fabric_id, SUM(l.qty) AS q FROM dbo.tailoring_fabric_lines l WHERE l.state = 'RESERVED' GROUP BY l.fabric_id) r ON r.fabric_id = f.id
        WHERE f.reserved_qty <> ISNULL(r.q, 0);
       SELECT s.invoice_no FROM dbo.sales s
         JOIN (SELECT sale_id, SUM(revenue) AS r, SUM(cost) AS c, SUM(qty) AS q FROM dbo.sale_lines GROUP BY sale_id) l ON l.sale_id = s.id
        WHERE s.revenue <> l.r OR s.cost <> l.c OR s.total_qty <> l.q;
       SELECT o.order_no, o.status, ISNULL(e.n, 0) AS n FROM dbo.tailoring_orders o
         LEFT JOIN (SELECT order_id, COUNT(*) AS n FROM dbo.tailoring_entries WHERE kind = 'RECOGNITION' GROUP BY order_id) e ON e.order_id = o.id
        WHERE (o.status IN ('COMPLETED','DELIVERED') AND ISNULL(e.n, 0) <> 1) OR (o.status IN ('PENDING','IN_PROGRESS','CANCELLED') AND ISNULL(e.n, 0) <> 0);
       SELECT o.order_no FROM dbo.tailoring_fabric_lines l JOIN dbo.tailoring_orders o ON o.id = l.order_id
        WHERE l.state IN ('CONSUMED','WASTED','RETURNED') AND l.cost IS NULL;
       SELECT (SELECT COUNT(*) FROM dbo.fabrics) AS fabrics, (SELECT COUNT(*) FROM dbo.stock_movements) AS movements,
              (SELECT COUNT(*) FROM dbo.sales) AS sales, (SELECT COUNT(*) FROM dbo.tailoring_orders) AS orders,
              (SELECT COUNT(*) FROM dbo.expenses) AS expenses;`
    )
    for (const r of stock as { name: string; stock_qty: number; mq: number; stock_value: number; mv: number }[])
      issues.push({ level: 'error', message: `رصيد "${r.name}" لا يطابق حركات المخزون (الرصيد ${r.stock_qty / 100} م / الحركات ${r.mq / 100} م)` })
    for (const r of reserved as { name: string; reserved_qty: number; rq: number }[])
      issues.push({ level: 'error', message: `الكمية المحجوزة من "${r.name}" لا تطابق طلبات التفصيل المفتوحة` })
    for (const r of sales as { invoice_no: string }[]) issues.push({ level: 'error', message: `إجمالي الفاتورة ${r.invoice_no} لا يطابق بنودها` })
    for (const r of tailoring as { order_no: string; status: string; n: number }[])
      issues.push({ level: 'error', message: `طلب التفصيل ${r.order_no} (${r.status}) له ${r.n} قيد اعتراف بالإيراد` })
    for (const r of consumed as { order_no: string }[]) issues.push({ level: 'error', message: `بند قماش في الطلب ${r.order_no} بدون تكلفة` })

    if (deep) {
      try {
        await this.db.exec(`DBCC CHECKDB WITH NO_INFOMSGS`)
      } catch (e) {
        issues.push({ level: 'error', message: `فحص سلامة قاعدة البيانات: ${(e as Error).message}` })
      }
    }
    return {
      ok: issues.length === 0,
      checkedAt: new Date().toISOString(),
      issues,
      stats: (stats as HealthReport['stats'][])[0]
    }
  }
}
