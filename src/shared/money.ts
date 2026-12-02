/**
 * Exact money & quantity arithmetic.
 *
 * Units used everywhere in the system (database, services, IPC):
 *   - Money:    integer PIASTERS (قرش)  — 1 EGP = 100 piasters
 *   - Quantity: integer CENTIMETERS     — 1 meter = 100 cm
 *   - Unit prices are piasters PER METER.
 *
 * All rounding goes through `roundDiv`, which is exact (BigInt) and rounds half away from zero.
 * No floating-point arithmetic is ever used for money.
 */
import Decimal from 'decimal.js'

export type Piasters = number
export type Centimeters = number

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER)

function toSafeNumber(v: bigint): number {
  if (v > MAX_SAFE || v < -MAX_SAFE) throw new Error('القيمة أكبر من الحد المسموح')
  return Number(v)
}

function assertInt(n: number, label: string): void {
  if (!Number.isSafeInteger(n)) throw new Error(`${label}: قيمة غير صحيحة (${n})`)
}

/** Integer division of a/b rounded half away from zero. Exact for any safe integers. */
export function roundDiv(a: number | bigint, b: number | bigint): number {
  const A = BigInt(a)
  const B = BigInt(b)
  if (B === 0n) throw new Error('division by zero')
  const neg = A < 0n !== B < 0n
  const absA = A < 0n ? -A : A
  const absB = B < 0n ? -B : B
  let q = absA / absB
  const r = absA % absB
  if (r * 2n >= absB) q += 1n
  return toSafeNumber(neg ? -q : q)
}

/** Amount (piasters) for a quantity in cm at a price in piasters per meter. */
export function lineAmount(qtyCm: Centimeters, pricePerMeter: Piasters): Piasters {
  assertInt(qtyCm, 'الكمية')
  assertInt(pricePerMeter, 'السعر')
  return roundDiv(BigInt(qtyCm) * BigInt(pricePerMeter), 100n)
}

/** Per-meter rate (piasters/m) of an amount spread over a quantity. */
export function perMeter(amount: Piasters, qtyCm: Centimeters): Piasters {
  if (qtyCm === 0) return 0
  return roundDiv(BigInt(amount) * 100n, BigInt(qtyCm))
}

/**
 * Weighted-average-cost issue: the cost (piasters) of taking `qty` cm out of a pool that holds
 * `poolQty` cm worth `poolValue` piasters. Taking the whole pool takes the whole value, so the
 * pool never keeps orphan piasters.
 */
export function wacIssueCost(poolQty: Centimeters, poolValue: Piasters, qty: Centimeters): Piasters {
  assertInt(poolQty, 'رصيد المخزون')
  assertInt(poolValue, 'قيمة المخزون')
  assertInt(qty, 'الكمية')
  if (qty <= 0) throw new Error('الكمية يجب أن تكون أكبر من صفر')
  if (qty > poolQty) throw new Error('الكمية المطلوبة أكبر من الرصيد المتاح')
  if (qty === poolQty) return poolValue
  return roundDiv(BigInt(poolValue) * BigInt(qty), BigInt(poolQty))
}

/**
 * Cost of meters sold beyond the recorded balance (only when a shop sale reaches the cloud after the same
 * fabric was sold elsewhere: the sale really happened, so it is recorded). What the balance covers is
 * costed at weighted average; the rest at the last purchase price.
 */
export function shortIssueCost(poolQty: Centimeters, poolValue: Piasters, qty: Centimeters, lastUnitCost: Piasters): Piasters {
  if (qty <= poolQty) return wacIssueCost(poolQty, poolValue, qty)
  const covered = Math.max(poolQty, 0)
  const coveredValue = covered > 0 ? Math.max(poolValue, 0) : 0
  return coveredValue + lineAmount(qty - covered, lastUnitCost)
}

// ---------------------------------------------------------------- parsing (user input → integers)

function parseDecimal(input: string | number, label: string): Decimal {
  const s = String(input).trim().replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d))).replace(/[,،٬\s]/g, '').replace('٫', '.')
  if (s === '' || !/^-?\d*\.?\d+$/.test(s)) throw new Error(`${label}: رقم غير صحيح`)
  return new Decimal(s)
}

/** "125.5" EGP → 12550 piasters. Rejects more than 2 decimal places. */
export function parseEGP(input: string | number, label = 'المبلغ'): Piasters {
  const d = parseDecimal(input, label)
  if (d.decimalPlaces() > 2) throw new Error(`${label}: الحد الأقصى رقمين عشريين`)
  return toSafeNumber(BigInt(d.mul(100).toFixed(0)))
}

/** "3.25" meters → 325 cm. Rejects more than 2 decimal places. */
export function parseMeters(input: string | number, label = 'الكمية'): Centimeters {
  const d = parseDecimal(input, label)
  if (d.decimalPlaces() > 2) throw new Error(`${label}: الحد الأقصى رقمين عشريين (سنتيمتر)`)
  return toSafeNumber(BigInt(d.mul(100).toFixed(0)))
}

// ---------------------------------------------------------------- formatting (integers → text)

function fixed2(v: number): string {
  const neg = v < 0
  const abs = Math.abs(v)
  const int = Math.trunc(abs / 100)
  const frac = abs % 100
  const intStr = int.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${neg ? '-' : ''}${intStr}.${frac.toString().padStart(2, '0')}`
}

/** 12550 → "125.50" */
export function egpPlain(p: Piasters): string {
  return fixed2(p)
}

/** 12550 → "125.50 ج.م" */
export function formatEGP(p: Piasters | null | undefined): string {
  if (p === null || p === undefined) return '—'
  return `${fixed2(p)} ج.م`
}

/** 325 → "3.25 م" */
export function formatMeters(cm: Centimeters | null | undefined): string {
  if (cm === null || cm === undefined) return '—'
  return `${fixed2(cm)} م`
}

/** Value for an <input>: 12550 → "125.5", 12500 → "125" */
export function toInputEGP(p: Piasters | null | undefined): string {
  if (p === null || p === undefined) return ''
  return new Decimal(p).div(100).toString()
}

export function toInputMeters(cm: Centimeters | null | undefined): string {
  return toInputEGP(cm)
}

export function percent(part: number, whole: number): string {
  if (!whole) return '—'
  return `${new Decimal(part).div(whole).mul(100).toFixed(1)}%`
}
