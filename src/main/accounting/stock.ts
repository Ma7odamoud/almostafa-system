/**
 * The ONLY place where fabric stock changes. Every stock change:
 *   1. locks the fabric row (UPDLOCK) inside the caller's transaction,
 *   2. computes the value change (weighted-average cost for issues),
 *   3. updates the cached balances on `fabrics`,
 *   4. appends an immutable row to `stock_movements` with the running balance.
 */
import { shortIssueCost } from '@shared/money'
import { AppError, type Queryable } from '../db/sqlserver'
import { addNotice, insertRow, shortageAllowed, sqlNow } from '../sync/context'

export type MovementKind =
  | 'OPENING'
  | 'PURCHASE'
  | 'PURCHASE_REVERSAL'
  | 'SALE'
  | 'SALE_REVERSAL'
  | 'TAILORING_CONSUME'
  | 'TAILORING_RETURN'
  | 'ADJUSTMENT'

export interface FabricBalance {
  id: number
  name: string
  sku: string
  stock_qty: number
  stock_value: number
  reserved_qty: number
  last_purchase_cost: number
  is_archived: boolean
}

export async function lockFabric(q: Queryable, fabricId: number): Promise<FabricBalance> {
  const f = await q.one<FabricBalance>(
    `SELECT id, name, sku, stock_qty, stock_value, reserved_qty, last_purchase_cost, is_archived
       FROM dbo.fabrics WITH (UPDLOCK, ROWLOCK) WHERE id = @id`,
    { id: fabricId }
  )
  if (!f) throw new AppError('صنف القماش غير موجود')
  return f
}

export interface MovementInput {
  fabricId: number
  kind: MovementKind
  /** + adds to stock, − removes from stock (centimeters, never 0). */
  qtyDelta: number
  /**
   * Value change in piasters. Required for stock-in (purchase, opening, returns at original cost).
   * Omit for stock-out: weighted-average cost is computed here.
   */
  valueDelta?: number
  date: string
  refType?: string
  refId?: number
  note?: string
  /** For stock-out: whether quantity reserved for tailoring orders may be used (true only when consuming a reservation). */
  useReserved?: boolean
}

export interface MovementResult {
  /** Absolute value moved (piasters). For stock-out this is the cost of goods issued. */
  value: number
  qtyAfter: number
  valueAfter: number
}

export async function moveStock(q: Queryable, m: MovementInput): Promise<MovementResult> {
  if (!Number.isSafeInteger(m.qtyDelta) || m.qtyDelta === 0) throw new AppError('الكمية يجب أن تكون رقماً صحيحاً غير صفري')
  const f = await lockFabric(q, m.fabricId)

  let valueDelta: number
  /** shop sale arriving in the cloud after the fabric was sold elsewhere: recorded anyway */
  let short = false
  if (m.qtyDelta > 0) {
    if (m.valueDelta === undefined || m.valueDelta < 0) throw new AppError('قيمة الإضافة للمخزون غير صالحة')
    valueDelta = m.valueDelta
  } else {
    const qty = -m.qtyDelta
    const available = m.useReserved ? f.stock_qty : f.stock_qty - f.reserved_qty
    short = qty > available && shortageAllowed()
    if (qty > available && !short) {
      const reservedNote = !m.useReserved && f.reserved_qty > 0 ? ` (منها ${(f.reserved_qty / 100).toFixed(2)} م محجوزة لطلبات تفصيل)` : ''
      throw new AppError(
        `الكمية غير كافية من "${f.name}": المتاح ${(available / 100).toFixed(2)} م والمطلوب ${(qty / 100).toFixed(2)} م${reservedNote}`
      )
    }
    if (m.valueDelta !== undefined) {
      // explicit value (e.g. purchase reversal at original cost) — never leave orphan value or go negative
      let v = -Math.abs(m.valueDelta)
      if (qty === f.stock_qty) v = -f.stock_value
      if (f.stock_value + v < 0) v = -f.stock_value
      valueDelta = v
    } else {
      valueDelta = -shortIssueCost(f.stock_qty, f.stock_value, qty, f.last_purchase_cost)
    }
    if (short) {
      const after = f.stock_qty - qty
      addNotice(
        `بيع المحل اتسجل رغم إن رصيد "${f.name}" في السحابة ما كانش يكفي (اتباع منه في مكان تاني). الرصيد بقى ${(after / 100).toFixed(2)} م. اعمل جرد للقماش ده، أو الغي واحدة من الفواتير.`
      )
    }
  }

  const qtyAfter = f.stock_qty + m.qtyDelta
  const valueAfter = f.stock_value + valueDelta
  if ((qtyAfter < 0 || valueAfter < 0) && !short) throw new AppError('لا يمكن أن يصبح رصيد المخزون سالباً')

  await q.exec(
    `UPDATE dbo.fabrics SET stock_qty = @qa, stock_value = @va, updated_at = ${sqlNow()} WHERE id = @id`,
    { qa: qtyAfter, va: valueAfter, id: m.fabricId }
  )
  await insertRow(q, 'stock_movements', {
    fabric_id: m.fabricId,
    business_date: m.date,
    kind: m.kind,
    qty_delta: m.qtyDelta,
    value_delta: valueDelta,
    ref_type: m.refType ?? null,
    ref_id: m.refId ?? null,
    qty_after: qtyAfter,
    value_after: valueAfter,
    note: m.note ?? null
  })
  return { value: Math.abs(valueDelta), qtyAfter, valueAfter }
}

/** Change reserved quantity (tailoring reservations). delta > 0 reserves, < 0 releases. */
export async function reserve(q: Queryable, fabricId: number, delta: number): Promise<void> {
  const f = await lockFabric(q, fabricId)
  const next = f.reserved_qty + delta
  if (next < 0) throw new AppError('خطأ في رصيد الحجز')
  if (delta > 0 && next > f.stock_qty) {
    throw new AppError(
      `لا توجد كمية كافية لحجزها من "${f.name}": المتاح ${((f.stock_qty - f.reserved_qty) / 100).toFixed(2)} م والمطلوب ${(delta / 100).toFixed(2)} م`
    )
  }
  await q.exec(`UPDATE dbo.fabrics SET reserved_qty = @r, updated_at = ${sqlNow()} WHERE id = @id`, { r: next, id: fabricId })
}

export async function audit(q: Queryable, action: string, entity: string, entityId: number | null, details?: unknown): Promise<void> {
  await insertRow(q, 'audit_log', {
    action,
    entity,
    entity_id: entityId,
    details: details === undefined ? null : JSON.stringify(details)
  })
}
