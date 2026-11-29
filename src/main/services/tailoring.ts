import {
  ListFilterInput,
  TailoringAdjustInput,
  TailoringCancelInput,
  TailoringOrderInput,
  TailoringPaymentInput,
  TailoringStatusInput
} from '@shared/contracts'
import { perMeter } from '@shared/money'
import type { Paged, TailoringEntry, TailoringLine, TailoringOrder, TailoringPayment, TailoringStatus } from '@shared/types'
import { AppError, type Database, type Queryable } from '../db/sqlserver'
import { audit, moveStock, reserve } from '../accounting/stock'
import { ensureCustomer, pageClause } from './common'

/**
 * Tailoring accounting (decisions D2/D3/D4):
 *  - On creation, store fabric is RESERVED (cannot be sold to someone else) — no stock or P&L effect.
 *  - IN_PROGRESS (cutting): fabric leaves stock at weighted-average cost (TAILORING_CONSUME). That cost
 *    is internal consumption: no fabric-sale revenue/profit is booked for it.
 *  - COMPLETED: one RECOGNITION entry = suit price − fabric cost − (tailor fee + extra costs).
 *    A filtered unique index guarantees an order can be recognized only once.
 *  - Later corrections → ADJUSTMENT entries; cancellations → fabric returned or written off (CANCEL_LOSS).
 *  - Customer payments (deposits) are cash only and never change profit.
 */
const ORDER_SELECT = `
  SELECT o.id, o.order_no, o.customer_id, COALESCE(o.customer_name, c.name) AS customer_name,
         COALESCE(o.customer_phone, c.phone) AS customer_phone, o.description, o.fabric_source,
         o.suit_price, o.tailor_fee, o.extra_costs, o.status,
         CONVERT(CHAR(10), o.order_date, 23) AS order_date, CONVERT(CHAR(10), o.due_date, 23) AS due_date,
         CONVERT(CHAR(10), o.started_date, 23) AS started_date, CONVERT(CHAR(10), o.completed_date, 23) AS completed_date,
         CONVERT(CHAR(10), o.delivered_date, 23) AS delivered_date, CONVERT(CHAR(10), o.cancelled_date, 23) AS cancelled_date,
         o.cancel_reason, o.measurements, o.notes,
         ISNULL(e.revenue, 0) AS e_revenue, ISNULL(e.fabric_cost, 0) AS e_fabric_cost, ISNULL(e.profit, 0) AS e_profit,
         ISNULL(lc.consumed_cost, 0) AS consumed_cost, ISNULL(lc.est_cost, 0) AS est_cost, ISNULL(lc.reserved_cnt, 0) AS reserved_cnt,
         ISNULL(lc.qty, 0) AS fabric_qty, lc.names AS fabric_names,
         ISNULL(p.paid, 0) AS paid
    FROM dbo.tailoring_orders o
    LEFT JOIN dbo.customers c ON c.id = o.customer_id
    OUTER APPLY (SELECT SUM(revenue) AS revenue, SUM(fabric_cost) AS fabric_cost, SUM(profit) AS profit
                   FROM dbo.tailoring_entries WHERE order_id = o.id) e
    OUTER APPLY (SELECT SUM(CASE WHEN l.state IN ('CONSUMED','WASTED') THEN l.cost END) AS consumed_cost,
                        SUM(CASE WHEN l.state = 'RESERVED' THEN
                              CASE WHEN f.stock_qty > 0 THEN (l.qty * f.stock_value + f.stock_qty / 2) / f.stock_qty
                                   ELSE (l.qty * f.last_purchase_cost + 50) / 100 END END) AS est_cost,
                        SUM(CASE WHEN l.state = 'RESERVED' THEN 1 ELSE 0 END) AS reserved_cnt,
                        SUM(CASE WHEN l.state IN ('RESERVED','CONSUMED','WASTED') THEN l.qty ELSE 0 END) AS qty,
                        STRING_AGG(CASE WHEN l.state <> 'RELEASED' THEN f.name END, N'، ') AS names
                   FROM dbo.tailoring_fabric_lines l JOIN dbo.fabrics f ON f.id = l.fabric_id
                  WHERE l.order_id = o.id) lc
    OUTER APPLY (SELECT SUM(amount) AS paid FROM dbo.tailoring_payments WHERE order_id = o.id) p`

type OrderRow = Omit<TailoringOrder, 'fabric_cost' | 'fabric_cost_is_estimate' | 'profit' | 'profit_is_projected' | 'remaining'> & {
  e_revenue: number
  e_fabric_cost: number
  e_profit: number
  consumed_cost: number
  est_cost: number
  reserved_cnt: number
}

function finalize(r: OrderRow): TailoringOrder {
  const { e_revenue, e_fabric_cost, e_profit, consumed_cost, est_cost, reserved_cnt, ...o } = r
  const recognized = o.status === 'COMPLETED' || o.status === 'DELIVERED'
  const cancelled = o.status === 'CANCELLED'
  if (recognized || cancelled) {
    const due = recognized ? e_revenue : 0
    return { ...o, fabric_cost: e_fabric_cost, fabric_cost_is_estimate: false, profit: e_profit, profit_is_projected: false, remaining: due - o.paid }
  }
  const fabricCost = consumed_cost + est_cost
  return {
    ...o,
    fabric_cost: fabricCost,
    fabric_cost_is_estimate: reserved_cnt > 0,
    profit: o.suit_price - fabricCost - o.tailor_fee - o.extra_costs,
    profit_is_projected: true,
    remaining: o.suit_price - o.paid
  }
}

interface LockedOrder {
  id: number
  order_no: string
  status: TailoringStatus
  suit_price: number
  tailor_fee: number
  extra_costs: number
  order_date: string
  completed_date: string | null
}

async function lockOrder(q: Queryable, id: number): Promise<LockedOrder> {
  const o = await q.one<LockedOrder>(
    `SELECT id, order_no, status, suit_price, tailor_fee, extra_costs, CONVERT(CHAR(10), order_date, 23) AS order_date,
            CONVERT(CHAR(10), completed_date, 23) AS completed_date
       FROM dbo.tailoring_orders WITH (UPDLOCK, ROWLOCK) WHERE id = @id`,
    { id }
  )
  if (!o) throw new AppError('طلب التفصيل غير موجود')
  return o
}

const STATUS_AR: Record<TailoringStatus, string> = {
  PENDING: 'قيد الانتظار',
  IN_PROGRESS: 'جاري التنفيذ',
  COMPLETED: 'مكتمل',
  DELIVERED: 'تم التسليم',
  CANCELLED: 'ملغي'
}

export class TailoringService {
  constructor(private db: Database) {}

  // ---------------------------------------------------------------- create / edit
  async save(input: TailoringOrderInput): Promise<TailoringOrder> {
    const d = TailoringOrderInput.parse(input)
    if (d.dueDate && d.dueDate < d.orderDate) throw new AppError('تاريخ التسليم المتوقع قبل تاريخ الطلب')
    const id = await this.db.tx(async (q) => {
      const customerId = await ensureCustomer(q, d.customerId, d.customerName, d.customerPhone)
      let orderId: number
      if (d.id) {
        const o = await lockOrder(q, d.id)
        if (o.status !== 'PENDING' && o.status !== 'IN_PROGRESS') throw new AppError(`لا يمكن تعديل طلب حالته "${STATUS_AR[o.status]}"`)
        orderId = o.id
        await q.exec(
          `UPDATE dbo.tailoring_orders SET customer_id=@c, customer_name=@cn, customer_phone=@cp, description=@desc, fabric_source=@src,
                  suit_price=@price, tailor_fee=@fee, extra_costs=@extra, order_date=@od, due_date=@dd, measurements=@m, notes=@n,
                  updated_at=SYSDATETIME()
            WHERE id=@id`,
          {
            id: orderId,
            c: customerId,
            cn: d.customerName,
            cp: d.customerPhone,
            desc: d.description,
            src: d.fabricSource,
            price: d.suitPrice,
            fee: d.tailorFee,
            extra: d.extraCosts,
            od: d.orderDate,
            dd: d.dueDate ?? null,
            m: d.measurements,
            n: d.notes
          }
        )
        const current = await q.query<{ id: number; fabric_id: number; qty: number; state: string }>(
          `SELECT id, fabric_id, qty, state FROM dbo.tailoring_fabric_lines WHERE order_id=@id AND state IN ('RESERVED','CONSUMED') ORDER BY id`,
          { id: orderId }
        )
        const key = (ls: { fabricId: number; qty: number }[]) => ls.map((l) => `${l.fabricId}:${l.qty}`).sort().join('|')
        const changed = key(current.map((l) => ({ fabricId: l.fabric_id, qty: l.qty }))) !== key(d.lines)
        if (changed) {
          if (o.status !== 'PENDING') throw new AppError('لا يمكن تغيير القماش بعد بدء التنفيذ (تم قص القماش)')
          for (const l of current) {
            await reserve(q, l.fabric_id, -l.qty)
            await q.exec(`UPDATE dbo.tailoring_fabric_lines SET state='RELEASED' WHERE id=@id`, { id: l.id })
          }
          await this.reserveLines(q, orderId, d.lines)
        }
        await audit(q, 'UPDATE', 'tailoring', orderId, d)
      } else {
        const r = await q.one<{ id: number }>(
          `INSERT INTO dbo.tailoring_orders(customer_id, customer_name, customer_phone, description, fabric_source, suit_price, tailor_fee,
                  extra_costs, status, order_date, due_date, measurements, notes)
           OUTPUT inserted.id VALUES (@c, @cn, @cp, @desc, @src, @price, @fee, @extra, 'PENDING', @od, @dd, @m, @n)`,
          {
            c: customerId,
            cn: d.customerName,
            cp: d.customerPhone,
            desc: d.description,
            src: d.fabricSource,
            price: d.suitPrice,
            fee: d.tailorFee,
            extra: d.extraCosts,
            od: d.orderDate,
            dd: d.dueDate ?? null,
            m: d.measurements,
            n: d.notes
          }
        )
        orderId = r!.id
        await this.reserveLines(q, orderId, d.lines)
        if (d.deposit > 0) {
          if (d.deposit > d.suitPrice) throw new AppError('العربون أكبر من سعر البدلة')
          await q.exec(`INSERT INTO dbo.tailoring_payments(order_id, business_date, kind, amount, note) VALUES (@o, @d, 'DEPOSIT', @a, N'عربون')`, {
            o: orderId,
            d: d.orderDate,
            a: d.deposit
          })
        }
        await audit(q, 'CREATE', 'tailoring', orderId, d)
      }
      return orderId
    })
    return this.get(id)
  }

  private async reserveLines(q: Queryable, orderId: number, lines: { fabricId: number; qty: number }[]): Promise<void> {
    for (const l of lines) {
      const f = await q.one<{ is_archived: boolean; name: string }>('SELECT is_archived, name FROM dbo.fabrics WHERE id=@id', { id: l.fabricId })
      if (!f) throw new AppError('صنف القماش غير موجود')
      if (f.is_archived) throw new AppError(`الصنف "${f.name}" مؤرشف`)
      await reserve(q, l.fabricId, l.qty)
      await q.exec(`INSERT INTO dbo.tailoring_fabric_lines(order_id, fabric_id, qty, state) VALUES (@o, @f, @q, 'RESERVED')`, {
        o: orderId,
        f: l.fabricId,
        q: l.qty
      })
    }
  }

  // ---------------------------------------------------------------- status workflow
  async setStatus(input: TailoringStatusInput): Promise<TailoringOrder> {
    const d = TailoringStatusInput.parse(input)
    await this.db.tx(async (q) => {
      const o = await lockOrder(q, d.id)
      if (d.date < o.order_date) throw new AppError('التاريخ قبل تاريخ الطلب')
      const from = o.status
      if (from === 'CANCELLED') throw new AppError('الطلب ملغي')
      if (from === 'DELIVERED') throw new AppError('تم تسليم الطلب بالفعل')

      if (d.status === 'IN_PROGRESS') {
        if (from !== 'PENDING') throw new AppError(`لا يمكن الانتقال إلى "جاري التنفيذ" من "${STATUS_AR[from]}"`)
        await this.consume(q, o, d.date)
        await q.exec(`UPDATE dbo.tailoring_orders SET status='IN_PROGRESS', started_date=@d, updated_at=SYSDATETIME() WHERE id=@id`, { d: d.date, id: o.id })
      } else if (d.status === 'COMPLETED') {
        if (from !== 'PENDING' && from !== 'IN_PROGRESS') throw new AppError(`الطلب بالفعل "${STATUS_AR[from]}"`)
        await this.complete(q, o, d.date, from === 'PENDING')
      } else if (d.status === 'DELIVERED') {
        if (from === 'PENDING' || from === 'IN_PROGRESS') await this.complete(q, o, d.date, from === 'PENDING')
        else if (o.completed_date && d.date < o.completed_date) throw new AppError('تاريخ التسليم قبل تاريخ الاكتمال')
        await q.exec(`UPDATE dbo.tailoring_orders SET status='DELIVERED', delivered_date=@d, updated_at=SYSDATETIME() WHERE id=@id`, { d: d.date, id: o.id })
      }
      await audit(q, 'STATUS', 'tailoring', o.id, { from, to: d.status, date: d.date })
    })
    return this.get(d.id)
  }

  /** Reserved fabric leaves stock at weighted-average cost (internal consumption, no sale). */
  private async consume(q: Queryable, o: LockedOrder, date: string): Promise<void> {
    const lines = await q.query<{ id: number; fabric_id: number; qty: number }>(
      `SELECT id, fabric_id, qty FROM dbo.tailoring_fabric_lines WHERE order_id=@id AND state='RESERVED' ORDER BY id`,
      { id: o.id }
    )
    for (const l of lines) {
      await reserve(q, l.fabric_id, -l.qty)
      const res = await moveStock(q, {
        fabricId: l.fabric_id,
        kind: 'TAILORING_CONSUME',
        qtyDelta: -l.qty,
        useReserved: true,
        date,
        refType: 'TAILORING',
        refId: o.id,
        note: `استهلاك قماش لطلب ${o.order_no}`
      })
      await q.exec(`UPDATE dbo.tailoring_fabric_lines SET state='CONSUMED', cost=@c, unit_cost=@uc, consumed_date=@d WHERE id=@id`, {
        c: res.value,
        uc: perMeter(res.value, l.qty),
        d: date,
        id: l.id
      })
    }
  }

  private async complete(q: Queryable, o: LockedOrder, date: string, needsStart: boolean): Promise<void> {
    await this.consume(q, o, date)
    const fc = await q.one<{ c: number }>(
      `SELECT ISNULL(SUM(cost), 0) AS c FROM dbo.tailoring_fabric_lines WHERE order_id=@id AND state='CONSUMED'`,
      { id: o.id }
    )
    const fabricCost = fc!.c
    const tailoringCost = o.tailor_fee + o.extra_costs
    await q.exec(
      `INSERT INTO dbo.tailoring_entries(order_id, business_date, kind, revenue, fabric_cost, tailoring_cost, profit, note)
       VALUES (@o, @d, 'RECOGNITION', @r, @fc, @tc, @p, @n)`,
      { o: o.id, d: date, r: o.suit_price, fc: fabricCost, tc: tailoringCost, p: o.suit_price - fabricCost - tailoringCost, n: `اكتمال الطلب ${o.order_no}` }
    )
    await q.exec(
      `UPDATE dbo.tailoring_orders SET status='COMPLETED', completed_date=@d, started_date=COALESCE(started_date, @sd), updated_at=SYSDATETIME() WHERE id=@id`,
      { d: date, sd: needsStart ? date : null, id: o.id }
    )
  }

  // ---------------------------------------------------------------- cancellation & corrections
  async cancel(input: TailoringCancelInput): Promise<TailoringOrder> {
    const d = TailoringCancelInput.parse(input)
    await this.db.tx(async (q) => {
      const o = await lockOrder(q, d.id)
      if (o.status === 'CANCELLED') throw new AppError('الطلب ملغي بالفعل')
      if (o.status === 'COMPLETED' || o.status === 'DELIVERED') {
        throw new AppError('لا يمكن إلغاء طلب مكتمل. استخدم "تسوية" لتسجيل مرتجع أو خصم دون المساس بالسجلات السابقة.')
      }
      if (d.date < o.order_date) throw new AppError('تاريخ الإلغاء قبل تاريخ الطلب')
      const lines = await q.query<{ id: number; fabric_id: number; qty: number; state: string; cost: number | null }>(
        `SELECT id, fabric_id, qty, state, cost FROM dbo.tailoring_fabric_lines WHERE order_id=@id AND state IN ('RESERVED','CONSUMED')`,
        { id: o.id }
      )
      let wasted = 0
      for (const l of lines) {
        if (l.state === 'RESERVED') {
          await reserve(q, l.fabric_id, -l.qty)
          await q.exec(`UPDATE dbo.tailoring_fabric_lines SET state='RELEASED' WHERE id=@id`, { id: l.id })
        } else if (d.fabricAction === 'RETURN') {
          await moveStock(q, {
            fabricId: l.fabric_id,
            kind: 'TAILORING_RETURN',
            qtyDelta: l.qty,
            valueDelta: l.cost ?? 0,
            date: d.date,
            refType: 'TAILORING',
            refId: o.id,
            note: `إرجاع قماش من طلب ملغي ${o.order_no}`
          })
          await q.exec(`UPDATE dbo.tailoring_fabric_lines SET state='RETURNED' WHERE id=@id`, { id: l.id })
        } else {
          wasted += l.cost ?? 0
          await q.exec(`UPDATE dbo.tailoring_fabric_lines SET state='WASTED' WHERE id=@id`, { id: l.id })
        }
      }
      if (wasted > 0 || d.sunkCost > 0) {
        await q.exec(
          `INSERT INTO dbo.tailoring_entries(order_id, business_date, kind, revenue, fabric_cost, tailoring_cost, profit, note)
           VALUES (@o, @d, 'CANCEL_LOSS', 0, @fc, @tc, @p, @n)`,
          { o: o.id, d: d.date, fc: wasted, tc: d.sunkCost, p: -(wasted + d.sunkCost), n: `خسارة إلغاء الطلب ${o.order_no}: ${d.reason}` }
        )
      }
      if (d.refundDeposit) {
        const paid = (await q.one<{ p: number }>('SELECT ISNULL(SUM(amount),0) AS p FROM dbo.tailoring_payments WHERE order_id=@id', { id: o.id }))!.p
        if (paid > 0) {
          await q.exec(`INSERT INTO dbo.tailoring_payments(order_id, business_date, kind, amount, note) VALUES (@o, @d, 'REFUND', @a, N'رد العربون عند الإلغاء')`, {
            o: o.id,
            d: d.date,
            a: -paid
          })
        }
      }
      await q.exec(
        `UPDATE dbo.tailoring_orders SET status='CANCELLED', cancelled_date=@d, cancel_reason=@r, updated_at=SYSDATETIME() WHERE id=@id`,
        { d: d.date, r: d.reason, id: o.id }
      )
      await audit(q, 'CANCEL', 'tailoring', o.id, d)
    })
    return this.get(d.id)
  }

  /** Post-completion correction (discount, refund, cost discovered later) dated on the correction day. */
  async adjust(input: TailoringAdjustInput): Promise<TailoringOrder> {
    const d = TailoringAdjustInput.parse(input)
    if (d.revenueDelta === 0 && d.tailoringCostDelta === 0) throw new AppError('أدخل قيمة التسوية')
    await this.db.tx(async (q) => {
      const o = await lockOrder(q, d.id)
      if (o.status !== 'COMPLETED' && o.status !== 'DELIVERED') throw new AppError('التسوية متاحة للطلبات المكتملة فقط. عدّل الطلب مباشرة قبل اكتماله.')
      if (o.completed_date && d.date < o.completed_date) throw new AppError('تاريخ التسوية قبل تاريخ اكتمال الطلب')
      const tot = await q.one<{ r: number; tc: number }>(
        'SELECT ISNULL(SUM(revenue),0) AS r, ISNULL(SUM(tailoring_cost),0) AS tc FROM dbo.tailoring_entries WHERE order_id=@id',
        { id: o.id }
      )
      if (tot!.r + d.revenueDelta < 0) throw new AppError('لا يمكن أن يصبح إيراد الطلب سالباً')
      if (tot!.tc + d.tailoringCostDelta < 0) throw new AppError('لا يمكن أن تصبح تكلفة التفصيل سالبة')
      await q.exec(
        `INSERT INTO dbo.tailoring_entries(order_id, business_date, kind, revenue, fabric_cost, tailoring_cost, profit, note)
         VALUES (@o, @d, 'ADJUSTMENT', @r, 0, @tc, @p, @n)`,
        { o: o.id, d: d.date, r: d.revenueDelta, tc: d.tailoringCostDelta, p: d.revenueDelta - d.tailoringCostDelta, n: d.note }
      )
      await audit(q, 'ADJUST', 'tailoring', o.id, d)
    })
    return this.get(d.id)
  }

  async addPayment(input: TailoringPaymentInput): Promise<TailoringOrder> {
    const d = TailoringPaymentInput.parse(input)
    await this.db.tx(async (q) => {
      const o = await lockOrder(q, d.id)
      const s = await q.one<{ paid: number; rev: number }>(
        `SELECT (SELECT ISNULL(SUM(amount),0) FROM dbo.tailoring_payments WHERE order_id=@id) AS paid,
                (SELECT ISNULL(SUM(revenue),0) FROM dbo.tailoring_entries WHERE order_id=@id) AS rev`,
        { id: o.id }
      )
      const due = o.status === 'CANCELLED' ? 0 : o.status === 'COMPLETED' || o.status === 'DELIVERED' ? s!.rev : o.suit_price
      if (d.kind === 'REFUND') {
        if (d.amount > s!.paid) throw new AppError('المبلغ المرتجع أكبر من المدفوع')
      } else {
        if (o.status === 'CANCELLED') throw new AppError('الطلب ملغي')
        if (s!.paid + d.amount > due) throw new AppError(`المبلغ أكبر من المتبقي (${((due - s!.paid) / 100).toFixed(2)} ج.م)`)
      }
      await q.exec(`INSERT INTO dbo.tailoring_payments(order_id, business_date, kind, amount, note) VALUES (@o, @d, @k, @a, @n)`, {
        o: o.id,
        d: d.date,
        k: d.kind,
        a: d.kind === 'REFUND' ? -d.amount : d.amount,
        n: d.note
      })
      await audit(q, 'PAYMENT', 'tailoring', o.id, d)
    })
    return this.get(d.id)
  }

  // ---------------------------------------------------------------- queries
  async get(id: number): Promise<TailoringOrder> {
    const row = await this.db.one<OrderRow>(`${ORDER_SELECT} WHERE o.id=@id`, { id })
    if (!row) throw new AppError('طلب التفصيل غير موجود')
    const o = finalize(row)
    const [lines, entries, payments] = await this.db.multi(
      `SELECT l.id, l.fabric_id, f.name AS fabric_name, f.sku, l.qty, l.state, l.unit_cost, l.cost,
              CASE WHEN f.stock_qty > 0 THEN (l.qty * f.stock_value + f.stock_qty / 2) / f.stock_qty ELSE (l.qty * f.last_purchase_cost + 50) / 100 END AS estimated_cost,
              CONVERT(CHAR(10), l.consumed_date, 23) AS consumed_date
         FROM dbo.tailoring_fabric_lines l JOIN dbo.fabrics f ON f.id = l.fabric_id
        WHERE l.order_id=@id AND l.state <> 'RELEASED' ORDER BY l.id;
       SELECT id, CONVERT(CHAR(10), business_date, 23) AS business_date, CONVERT(VARCHAR(19), created_at, 120) AS created_at,
              kind, revenue, fabric_cost, tailoring_cost, profit, note
         FROM dbo.tailoring_entries WHERE order_id=@id ORDER BY id;
       SELECT id, CONVERT(CHAR(10), business_date, 23) AS business_date, CONVERT(VARCHAR(19), created_at, 120) AS created_at, kind, amount, note
         FROM dbo.tailoring_payments WHERE order_id=@id ORDER BY id;`,
      { id }
    )
    o.lines = lines as unknown as TailoringLine[]
    o.entries = entries as unknown as TailoringEntry[]
    o.payments = payments as unknown as TailoringPayment[]
    return o
  }

  async list(input: ListFilterInput): Promise<Paged<TailoringOrder>> {
    const f = ListFilterInput.parse(input)
    const where: string[] = []
    if (f.status === 'OPEN') where.push(`o.status IN ('PENDING','IN_PROGRESS','COMPLETED')`)
    else if (f.status) where.push('o.status = @status')
    if (f.from) where.push('o.order_date >= @from')
    if (f.to) where.push('o.order_date <= @to')
    if (f.fabricId) where.push(`EXISTS (SELECT 1 FROM dbo.tailoring_fabric_lines l WHERE l.order_id = o.id AND l.fabric_id = @fid AND l.state <> 'RELEASED')`)
    if (f.search) where.push('(o.order_no LIKE @s OR o.customer_name LIKE @s OR o.customer_phone LIKE @s OR c.name LIKE @s OR o.description LIKE @s)')
    const w = where.length ? 'WHERE ' + where.join(' AND ') : ''
    const params = { status: f.status, from: f.from ?? null, to: f.to ?? null, fid: f.fabricId ?? null, s: f.search ? `%${f.search}%` : null, ...pageClause(f.page, f.pageSize) }
    const [rows, total] = await this.db.multi(
      `${ORDER_SELECT} ${w}
        ORDER BY CASE o.status WHEN 'IN_PROGRESS' THEN 0 WHEN 'PENDING' THEN 1 WHEN 'COMPLETED' THEN 2 ELSE 3 END, o.id DESC
        OFFSET @off ROWS FETCH NEXT @ps ROWS ONLY;
       SELECT COUNT(*) AS n FROM dbo.tailoring_orders o LEFT JOIN dbo.customers c ON c.id = o.customer_id ${w};`,
      params
    )
    return { rows: (rows as unknown as OrderRow[]).map(finalize), total: (total[0] as { n: number }).n, page: f.page, pageSize: f.pageSize }
  }

  async due(days: number): Promise<TailoringOrder[]> {
    const rows = await this.db.query<OrderRow>(
      `${ORDER_SELECT} WHERE o.status IN ('PENDING','IN_PROGRESS','COMPLETED') AND o.due_date IS NOT NULL
          AND o.due_date <= DATEADD(day, @d, CAST(GETDATE() AS DATE)) ORDER BY o.due_date`,
      { d: days }
    )
    return rows.map(finalize)
  }
}
