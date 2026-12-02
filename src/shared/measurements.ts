/**
 * The customer's measurements, the same fields and names as the customers app
 * (customers_data.json → customers[].measurements).
 */
export const UPPER_KEYS = ['chest', 'belly', 'shoulder', 'sleeve', 'jacketLen', 'neck'] as const
export const LOWER_KEYS = ['waist', 'seat', 'thigh', 'trouserLen', 'leg', 'fly'] as const
export const MEASUREMENT_KEYS = [...UPPER_KEYS, ...LOWER_KEYS] as const
export type MeasurementKey = (typeof MEASUREMENT_KEYS)[number]
export type Measurements = Partial<Record<MeasurementKey, string>>

export const MEASUREMENT_LABELS: Record<MeasurementKey, string> = {
  chest: 'الصدر',
  belly: 'بطن',
  shoulder: 'كتف',
  sleeve: 'كم',
  jacketLen: 'طول الجاكيت',
  neck: 'ياقة',
  waist: 'وسط',
  seat: 'هنش',
  thigh: 'فخد',
  trouserLen: 'طول البنطلون',
  leg: 'رجل',
  fly: 'بتلته'
}

/** Garment types offered for an item (any other text is allowed too). */
export const ITEM_TYPES = ['بدلة', 'جلابية', 'بنطلون', 'جاكيت', 'قميص', 'بليزر'] as const

/** Keeps only known keys with a value. */
export function cleanMeasurements(m: unknown): Measurements {
  const out: Measurements = {}
  if (!m || typeof m !== 'object') return out
  for (const k of MEASUREMENT_KEYS) {
    const v = (m as Record<string, unknown>)[k]
    if (v == null) continue
    const s = String(v).trim().slice(0, 30)
    if (s) out[k] = s
  }
  return out
}

export function parseMeasurements(json: string | null | undefined): Measurements {
  if (!json) return {}
  try {
    return cleanMeasurements(JSON.parse(json))
  } catch {
    return {}
  }
}

/** One readable text, for the order's measurements field and printing. */
export function measurementsText(m: Measurements, jacketNotes?: string | null, trouserNotes?: string | null): string {
  const part = (keys: readonly MeasurementKey[]) =>
    keys
      .filter((k) => m[k])
      .map((k) => `${MEASUREMENT_LABELS[k]}: ${m[k]}`)
      .join('، ')
  const lines: string[] = []
  const up = part(UPPER_KEYS)
  const low = part(LOWER_KEYS)
  if (up) lines.push(`الجاكيت: ${up}`)
  if (jacketNotes) lines.push(`ملاحظات الجاكيت: ${jacketNotes}`)
  if (low) lines.push(`البنطلون: ${low}`)
  if (trouserNotes) lines.push(`ملاحظات البنطلون: ${trouserNotes}`)
  return lines.join('\n')
}
