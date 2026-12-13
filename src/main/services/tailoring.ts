import {
  ListFilterInput,
  TailoringAdjustInput,
  TailoringCancelInput,
  TailoringCompleteInput,
  TailoringOrderInput,
  TailoringPaymentInput,
  TailoringStatusInput
} from '@shared/contracts'
import { addDays } from '@shared/dates'
import { perMeter } from '@shared/money'
import type { Paged, TailoringEntry, TailoringItem, TailoringLine, TailoringOrder, TailoringPayment, TailoringStatus } from '@shared/types'
import { AppError, type Database, type Queryable } from '../db/sqlserver'
import { audit, moveStock, reserve } from '../accounting/stock'
import { ensureCustomer, pageClause } from './common'
import { insertRow, sqlNow } from '../sync/context'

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
         o.cancel_reason, o.measurements, o.notes, CASE WHEN o.app_msg_id IS NULL THEN 0 ELSE 1 END AS from_app,
         ISNULL(it.n, 0) AS item_count, it.types AS item_types,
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
    OUTER APPLY (SELECT SUM(amount) AS paid FROM dbo.tailoring_payments WHERE order_id = o.id) p
    OUTER APPLY (SELECT COUNT(*) AS n, STRING_AGG(item_type, N' + ') WITHIN GROUP (ORDER BY sort, id) AS types
                   FROM dbo.tailoring_order_items WHERE order_id = o.id) it`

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
    if (d.deposit > d.suitPrice) throw new AppError('العربون أكبر من سعر الطلب')
    const id = await this.db.tx(async (q) => {
      if (d.appMsgId) {
        const done = await q.one<{ id: number }>('SELECT id FROM dbo.tailoring_orders WHERE app_msg_id = @m', { m: d.appMsgId })
        if (done) return done.id // the same order from the customers app, already recorded
      }
      const customerId = await ensureCustomer(q, d.customerId, d.customerName, d.customerPhone)
      let effectiveDueDate: string | null = d.dueDate ?? null
      if (!d.id && !effectiveDueDate) {
        // If this customer already has an open order on the same day with a delivery date, inherit it; otherwise default to +3 days
        if (customerId) {
          const sibling = await q.one<{ due_date: string }>(
            `SELECT TOP 1 CONVERT(CHAR(10), due_date, 23) AS due_date
               FROM dbo.tailoring_orders
              WHERE customer_id = @cid AND order_date = @od AND due_date IS NOT NULL
                AND status IN ('PENDING','IN_PROGRESS','COMPLETED')
              ORDER BY id DESC`,
            { cid: customerId, od: d.orderDate }
          )
          effectiveDueDate = sibling?.due_date ?? addDays(d.orderDate, 3)
        } else {
          effectiveDueDate = addDays(d.orderDate, 3)
        }
      }
      let orderId: number
      if (d.id) {
        const o = await lockOrder(q, d.id)
        if (o.status !== 'PENDING' && o.status !== 'IN_PROGRESS') throw new AppError(`لا يمكن تعديل طلب حالته "${STATUS_AR[o.status]}"`)
        orderId = o.id
        await q.exec(
          `UPDATE dbo.tailoring_orders SET customer_id=@c, customer_name=@cn, customer_phone=@cp, description=@desc, fabric_source=@src,
                  suit_price=@price, tailor_fee=@fee, extra_costs=@extra, order_date=@od, due_date=@dd, measurements=@m, notes=@n,
                  updated_at=${sqlNow()}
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
            dd: effectiveDueDate,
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
        if (d.items.length) {
          await q.exec('DELETE FROM dbo.tailoring_order_items WHERE order_id=@id', { id: orderId })
          await this.saveItems(q, orderId, d.items)
        }
        await audit(q, 'UPDATE', 'tailoring', orderId, d)
      } else {
        orderId = await insertRow(q, 'tailoring_orders', {
          customer_id: customerId,
          customer_name: d.customerName,
          customer_phone: d.customerPhone,
          description: d.description,
          fabric_source: d.fabricSource,
          suit_price: d.suitPrice,
          tailor_fee: d.tailorFee,
          extra_costs: d.extraCosts,
          status: 'PENDING',
          order_date: d.orderDate,
          due_date: effectiveDueDate,
          measurements: d.measurements,
          notes: d.notes,
          app_msg_id: d.appMsgId ?? null
        })
        await this.reserveLines(q, orderId, d.lines)
        if (d.items.length) await this.saveItems(q, orderId, d.items)
        if (d.deposit > 0) {
          await insertRow(q, 'tailoring_payments', { order_id: orderId, business_date: d.orderDate, kind: 'DEPOSIT', amount: d.deposit, note: 'عربون' })
        }
        await audit(q, 'CREATE', 'tailoring', orderId, d)
      }
      // If a delivery date was set, apply it automatically to any other open orders for the same customer on the same day that lack a delivery date
      if (customerId && effectiveDueDate) {
        await q.exec(
          `UPDATE dbo.tailoring_orders
              SET due_date = @dd, updated_at = ${sqlNow()}
            WHERE customer_id = @cid AND order_date = @od AND id <> @id
              AND status IN ('PENDING','IN_PROGRESS','COMPLETED') AND due_date IS NULL`,
          { dd: effectiveDueDate, cid: customerId, od: d.orderDate, id: orderId }
        )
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
      await insertRow(q, 'tailoring_fabric_lines', { order_id: orderId, fabric_id: l.fabricId, qty: l.qty, state: 'RESERVED' })
    }
  }

  /** The order's items; each item from the shop is matched to its own reserved (or cut) fabric line. */
  private async saveItems(q: Queryable, orderId: number, items: ReturnType<typeof TailoringOrderInput.parse>['items']): Promise<void> {
    const lines = await q.query<{ id: number; fabric_id: number; qty: number }>(
      `SELECT id, fabric_id, qty FROM dbo.tailoring_fabric_lines WHERE order_id=@id AND state IN ('RESERVED','CONSUMED') ORDER BY id`,
      { id: orderId }
    )
    const free = [...lines]
    let sort = 0
    for (const it of items) {
      let lineId: number | null = null
      let fabricName = it.fabricName
      if (it.fabricSource === 'STORE' && it.fabricId) {
        const i = free.findIndex((l) => l.fabric_id === it.fabricId && l.qty === it.qty)
        if (i >= 0) lineId = free.splice(i, 1)[0].id
        const f = await q.one<{ name: string }>('SELECT name FROM dbo.fabrics WHERE id=@id', { id: it.fabricId })
        fabricName = f?.name ?? fabricName
      }
      await insertRow(q, 'tailoring_order_items', {
        order_id: orderId,
        sort: sort++,
        item_type: it.itemType,
        fabric_source: it.fabricSource,
        fabric_id: it.fabricSource === 'STORE' ? (it.fabricId ?? null) : null,
        fabric_line_id: lineId,
        fabric_name: fabricName ?? null,
        qty: it.qty ?? null,
        price: it.price,
        tailor_fee: it.tailorFee,
        notes: it.notes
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
        await q.exec(`UPDATE dbo.tailoring_orders SET status='IN_PROGRESS', started_date=@d, updated_at=${sqlNow()} WHERE id=@id`, { d: d.date, id: o.id })
      } else if (d.status === 'COMPLETED') {
        if (from !== 'PENDING' && from !== 'IN_PROGRESS') throw new AppError(`الطلب بالفعل "${STATUS_AR[from]}"`)
        await this.complete(q, o, d.date, from === 'PENDING')
      } else if (d.status === 'DELIVERED') {
        if (from === 'PENDING' || from === 'IN_PROGRESS') await this.complete(q, o, d.date, from === 'PENDING')
        else if (o.completed_date && d.date < o.completed_date) throw new AppError('تاريخ التسليم قبل تاريخ الاكتمال')
        await q.exec(`UPDATE dbo.tailoring_orders SET status='DELIVERED', delivered_date=@d, updated_at=${sqlNow()} WHERE id=@id`, { d: d.date, id: o.id })
      }
      await audit(q, 'STATUS', 'tailoring', o.id, { from, to: d.status, date: d.date })
    })
    return this.get(d.id)
  }

  /**
   * The "Complete" button in the orders table: the order becomes completed (fabric cut if still reserved,
   * profit recorded) and whatever the customer still owes is recorded as paid, in one step.
   */
  async completeAndPay(input: TailoringCompleteInput): Promise<TailoringOrder> {
    const d = TailoringCompleteInput.parse(input)
    await this.db.tx(async (q) => {
      const o = await lockOrder(q, d.id)
      if (o.status === 'CANCELLED') throw new AppError('الطلب ملغي')
      if (d.date < o.order_date) throw new AppError('التاريخ قبل تاريخ الطلب')
      const from = o.status
      if (from === 'PENDING' || from === 'IN_PROGRESS') await this.complete(q, o, d.date, from === 'PENDING')
      const s = await q.one<{ paid: number; rev: number }>(
        `SELECT (SELECT ISNULL(SUM(amount),0) FROM dbo.tailoring_payments WHERE order_id=@id) AS paid,
                (SELECT ISNULL(SUM(revenue),0) FROM dbo.tailoring_entries WHERE order_id=@id) AS rev`,
        { id: o.id }
      )
      const remaining = s!.rev - s!.paid
      if (from !== 'PENDING' && from !== 'IN_PROGRESS' && remaining <= 0) throw new AppError('الطلب مكتمل ومدفوع بالكامل بالفعل')
      if (remaining > 0) {
        await insertRow(q, 'tailoring_payments', { order_id: o.id, business_date: d.date, kind: 'PAYMENT', amount: remaining, note: 'سداد الباقي عند الاكتمال' })
      }
      await audit(q, 'COMPLETE_PAY', 'tailoring', o.id, { from, date: d.date, paid: Math.max(0, remaining) })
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
    await insertRow(q, 'tailoring_entries', {
      order_id: o.id,
      business_date: date,
      kind: 'RECOGNITION',
      revenue: o.suit_price,
      fabric_cost: fabricCost,
      tailoring_cost: tailoringCost,
      profit: o.suit_price - fabricCost - tailoringCost,
      note: `اكتمال الطلب ${o.order_no}`
    })
    await q.exec(
      `UPDATE dbo.tailoring_orders SET status='COMPLETED', completed_date=@d, started_date=COALESCE(started_date, @sd), updated_at=${sqlNow()} WHERE id=@id`,
      { d: date, sd: needsStart ? date : null, id: o.id }
    )
  }

  // ---------------------------------------------------------------- cancellation & corrections
  async cancel(input: TailoringCancelInput): Promise<TailoringOrder> {
    const d = TailoringCancelInput.parse(input)
    await this.db.tx(async (q) => {
      const o = await lockOrder(q, d.id)
      if (o.status === 'CANCELLED') throw new AppError('الطلب ملغي بالفعل')
      if (d.date < o.order_date) throw new AppError('تاريخ الإلغاء قبل تاريخ الطلب')
      if (o.status === 'COMPLETED' || o.status === 'DELIVERED') {
        if (o.completed_date && d.date < o.completed_date) throw new AppError('تاريخ العكس قبل تاريخ اكتمال الطلب')
        const lines = await q.query<{ id: number; fabric_id: number; qty: number; state: string; cost: number | null }>(
          `SELECT id, fabric_id, qty, state, cost FROM dbo.tailoring_fabric_lines WHERE order_id=@id AND state = 'CONSUMED'`,
          { id: o.id }
        )
        const tot = await q.one<{ r: number; fc: number; tc: number }>(
          `SELECT ISNULL(SUM(revenue),0) AS r, ISNULL(SUM(fabric_cost),0) AS fc, ISNULL(SUM(tailoring_cost),0) AS tc
             FROM dbo.tailoring_entries WHERE order_id=@id`,
          { id: o.id }
        )
        const paid = (await q.one<{ p: number }>('SELECT ISNULL(SUM(amount),0) AS p FROM dbo.tailoring_payments WHERE order_id=@id', { id: o.id }))!.p
        if (!lines.length && tot!.r === 0 && tot!.fc === 0 && tot!.tc === 0 && paid === 0) {
          throw new AppError('تم عكس وإلغاء هذا الطلب بالفعل')
        }
        // 1) Return consumed store fabric back to warehouse stock at its exact consumed cost
        for (const l of lines) {
          await moveStock(q, {
            fabricId: l.fabric_id,
            kind: 'TAILORING_RETURN',
            qtyDelta: l.qty,
            valueDelta: l.cost ?? 0,
            date: d.date,
            refType: 'TAILORING',
            refId: o.id,
            note: `إرجاع قماش عند عكس طلب ${o.order_no}`
          })
          await q.exec(`UPDATE dbo.tailoring_fabric_lines SET state='RETURNED' WHERE id=@id`, { id: l.id })
        }
        // 2) Reverse revenue, fabric_cost, tailoring_cost, and profit back to 0
        if (tot!.r !== 0 || tot!.fc !== 0 || tot!.tc !== 0) {
          const rev = -tot!.r
          const fc = -tot!.fc
          const tc = -tot!.tc
          await insertRow(q, 'tailoring_entries', {
            order_id: o.id,
            business_date: d.date,
            kind: 'ADJUSTMENT',
            revenue: rev,
            fabric_cost: fc,
            tailoring_cost: tc,
            profit: rev - fc - tc,
            note: `عكس وإلغاء طلب مسلّم (${o.order_no}): ${d.reason}`
          })
        }
        // 3) Refund net payments so cash and customer paid become 0
        if (d.refundDeposit && paid > 0) {
          await insertRow(q, 'tailoring_payments', {
            order_id: o.id,
            business_date: d.date,
            kind: 'REFUND',
            amount: -paid,
            note: `عكس المدفوع عند إلغاء الطلب ${o.order_no}`
          })
        }
        // 4) Mark reversal in notes & bump updated_at (status stays immutable per trg_tailoring_orders_guard)
        await q.exec(
          `UPDATE dbo.tailoring_orders
              SET notes = LEFT(CONCAT(N'ملغي (تم عكس الطلب): ', @r, CASE WHEN notes IS NOT NULL AND LEN(notes) > 0 THEN N' — ' + notes ELSE N'' END), 1000),
                  updated_at = ${sqlNow()}
            WHERE id = @id`,
          { r: d.reason, id: o.id }
        )
        await audit(q, 'REVERSE_DELIVERED', 'tailoring', o.id, { ...d, returnedLines: lines.length, reversedRevenue: tot!.r, refunded: paid })
        return
      }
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
        await insertRow(q, 'tailoring_entries', {
          order_id: o.id,
          business_date: d.date,
          kind: 'CANCEL_LOSS',
          revenue: 0,
          fabric_cost: wasted,
          tailoring_cost: d.sunkCost,
          profit: -(wasted + d.sunkCost),
          note: `خسارة إلغاء الطلب ${o.order_no}: ${d.reason}`
        })
      }
      if (d.refundDeposit) {
        const paid = (await q.one<{ p: number }>('SELECT ISNULL(SUM(amount),0) AS p FROM dbo.tailoring_payments WHERE order_id=@id', { id: o.id }))!.p
        if (paid > 0) {
          await insertRow(q, 'tailoring_payments', { order_id: o.id, business_date: d.date, kind: 'REFUND', amount: -paid, note: 'رد العربون عند الإلغاء' })
        }
      }
      await q.exec(
        `UPDATE dbo.tailoring_orders SET status='CANCELLED', cancelled_date=@d, cancel_reason=@r, updated_at=${sqlNow()} WHERE id=@id`,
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
      await insertRow(q, 'tailoring_entries', {
        order_id: o.id,
        business_date: d.date,
        kind: 'ADJUSTMENT',
        revenue: d.revenueDelta,
        fabric_cost: 0,
        tailoring_cost: d.tailoringCostDelta,
        profit: d.revenueDelta - d.tailoringCostDelta,
        note: d.note
      })
      await audit(q, 'ADJUST', 'tailoring', o.id, d)
    })
    return this.get(d.id)
  }

  async addPayment(input: TailoringPaymentInput): Promise<TailoringOrder> {
    const d = TailoringPaymentInput.parse(input)
    await this.db.tx(async (q) => {
      const o = await lockOrder(q, d.id)
      if (d.appMsgId && (await q.one('SELECT 1 AS x FROM dbo.tailoring_payments WHERE app_msg_id = @m', { m: d.appMsgId }))) return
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
      await insertRow(q, 'tailoring_payments', {
        order_id: o.id,
        business_date: d.date,
        kind: d.kind,
        amount: d.kind === 'REFUND' ? -d.amount : d.amount,
        note: d.note,
        app_msg_id: d.appMsgId ?? null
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
    const [lines, entries, payments, items] = await this.db.multi(
      `SELECT l.id, l.fabric_id, f.name AS fabric_name, f.sku, l.qty, l.state, l.unit_cost, l.cost,
              CASE WHEN f.stock_qty > 0 THEN (l.qty * f.stock_value + f.stock_qty / 2) / f.stock_qty ELSE (l.qty * f.last_purchase_cost + 50) / 100 END AS estimated_cost,
              CONVERT(CHAR(10), l.consumed_date, 23) AS consumed_date
         FROM dbo.tailoring_fabric_lines l JOIN dbo.fabrics f ON f.id = l.fabric_id
        WHERE l.order_id=@id AND l.state <> 'RELEASED' ORDER BY l.id;
       SELECT id, CONVERT(CHAR(10), business_date, 23) AS business_date, CONVERT(VARCHAR(19), created_at, 120) AS created_at,
              kind, revenue, fabric_cost, tailoring_cost, profit, note
         FROM dbo.tailoring_entries WHERE order_id=@id ORDER BY id;
       SELECT id, CONVERT(CHAR(10), business_date, 23) AS business_date, CONVERT(VARCHAR(19), created_at, 120) AS created_at, kind, amount, note
         FROM dbo.tailoring_payments WHERE order_id=@id ORDER BY id;
       SELECT i.id, i.item_type, i.fabric_source, i.fabric_id, COALESCE(f.name, i.fabric_name) AS fabric_name, f.sku, i.qty, i.price, i.tailor_fee, i.notes,
              l.state AS line_state
         FROM dbo.tailoring_order_items i
         LEFT JOIN dbo.fabrics f ON f.id = i.fabric_id
         LEFT JOIN dbo.tailoring_fabric_lines l ON l.id = i.fabric_line_id
        WHERE i.order_id=@id ORDER BY i.sort, i.id;`,
      { id }
    )
    o.lines = lines as unknown as TailoringLine[]
    o.entries = entries as unknown as TailoringEntry[]
    o.payments = payments as unknown as TailoringPayment[]
    o.items = items as unknown as TailoringItem[]
    return o
  }

  async list(input: ListFilterInput): Promise<Paged<TailoringOrder>> {
    const f = ListFilterInput.parse(input)
    const where: string[] = []
    if (f.status === 'OPEN') where.push(`o.status IN ('PENDING','IN_PROGRESS','COMPLETED')`)
    else if (f.status) where.push('o.status = @status')
    if (f.from) where.push('o.order_date >= @from')
    if (f.to) where.push('o.order_date <= @to')
    if (f.customerId) where.push('o.customer_id = @cid')
    if (f.fabricId) where.push(`EXISTS (SELECT 1 FROM dbo.tailoring_fabric_lines l WHERE l.order_id = o.id AND l.fabric_id = @fid AND l.state <> 'RELEASED')`)
    if (f.search) where.push('(o.order_no LIKE @s OR o.customer_name LIKE @s OR o.customer_phone LIKE @s OR c.name LIKE @s OR c.phone LIKE @s OR o.description LIKE @s)')
    const w = where.length ? 'WHERE ' + where.join(' AND ') : ''
    const params = { status: f.status, from: f.from ?? null, to: f.to ?? null, fid: f.fabricId ?? null, cid: f.customerId ?? null, s: f.search ? `%${f.search}%` : null, ...pageClause(f.page, f.pageSize) }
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
    const orders = rows.map(finalize)
    const cids = [...new Set(orders.map((o) => o.customer_id).filter((x): x is number => x != null && x > 0))]
    if (cids.length) {
      const totals = await this.db.query<{ customer_id: number; open_orders: number; remaining: number }>(
        `SELECT o.customer_id,
                COUNT(*) AS open_orders,
                ISNULL(SUM(CASE WHEN o.remaining > 0 THEN o.remaining ELSE 0 END), 0) AS remaining
           FROM dbo.v_app_orders o
          WHERE o.customer_id IN (${cids.join(',')})
            AND o.status <> 'CANCELLED'
            AND NOT (o.status IN ('COMPLETED', 'DELIVERED') AND o.remaining <= 0)
          GROUP BY o.customer_id`
      )
      const byCid = new Map(totals.map((t) => [t.customer_id, t]))
      for (const o of orders) {
        const ct = o.customer_id ? byCid.get(o.customer_id) : undefined
        if (ct) {
          o.customer_open_orders = ct.open_orders
          o.customer_remaining = ct.remaining
        }
      }
    }
    return orders
  }
}
