/**
 * The ONLY place where fabric stock changes. Every stock change:
 *   1. locks the fabric row (UPDLOCK) inside the caller's transaction,
 *   2. computes the value change (weighted-average cost for issues),
 *   3. updates the cached balances on `fabrics`,
 *   4. appends an immutable row to `stock_movements` with the running balance.
 */
import { wacIssueCost } from '@shared/money'
import { AppError, type Queryable } from '../db/sqlserver'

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
  is_archived: boolean
}

export async function lockFabric(q: Queryable, fabricId: number): Promise<FabricBalance> {
  const f = await q.one<FabricBalance>(
    `SELECT id, name, sku, stock_qty, stock_value, reserved_qty, is_archived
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
  if (m.qtyDelta > 0) {
    if (m.valueDelta === undefined || m.valueDelta < 0) throw new AppError('قيمة الإضافة للمخزون غير صالحة')
    valueDelta = m.valueDelta
  } else {
    const qty = -m.qtyDelta
    const available = m.useReserved ? f.stock_qty : f.stock_qty - f.reserved_qty
    if (qty > available) {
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
      valueDelta = -wacIssueCost(f.stock_qty, f.stock_value, qty)
    }
  }

  const qtyAfter = f.stock_qty + m.qtyDelta
  const valueAfter = f.stock_value + valueDelta
  if (qtyAfter < 0 || valueAfter < 0) throw new AppError('لا يمكن أن يصبح رصيد المخزون سالباً')

  await q.exec(
    `UPDATE dbo.fabrics SET stock_qty = @qa, stock_value = @va, updated_at = SYSDATETIME() WHERE id = @id`,
    { qa: qtyAfter, va: valueAfter, id: m.fabricId }
  )
  await q.exec(
    `INSERT INTO dbo.stock_movements(fabric_id, business_date, kind, qty_delta, value_delta, ref_type, ref_id, qty_after, value_after, note)
     VALUES (@f, @d, @k, @qd, @vd, @rt, @ri, @qa, @va, @n)`,
    {
      f: m.fabricId,
      d: m.date,
      k: m.kind,
      qd: m.qtyDelta,
      vd: valueDelta,
      rt: m.refType ?? null,
      ri: m.refId ?? null,
      qa: qtyAfter,
      va: valueAfter,
      n: m.note ?? null
    }
  )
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
  await q.exec('UPDATE dbo.fabrics SET reserved_qty = @r, updated_at = SYSDATETIME() WHERE id = @id', { r: next, id: fabricId })
}

export async function audit(q: Queryable, action: string, entity: string, entityId: number | null, details?: unknown): Promise<void> {
  await q.exec('INSERT INTO dbo.audit_log(action, entity, entity_id, details) VALUES (@a, @e, @i, @d)', {
    a: action,
    e: entity,
    i: entityId,
    d: details === undefined ? null : JSON.stringify(details)
  })
}
