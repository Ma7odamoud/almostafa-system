/** Business dates are plain local calendar dates in ISO form: "YYYY-MM-DD". */
export type ISODate = string

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/

export function isISODate(s: unknown): s is ISODate {
  if (typeof s !== 'string' || !ISO_RE.test(s)) return false
  const d = new Date(`${s}T00:00:00`)
  return !Number.isNaN(d.getTime()) && toISODate(d) === s
}

export function toISODate(d: Date): ISODate {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function today(): ISODate {
  return toISODate(new Date())
}

export function parseISO(s: ISODate): Date {
  return new Date(`${s}T00:00:00`)
}

export function addDays(s: ISODate, n: number): ISODate {
  const d = parseISO(s)
  d.setDate(d.getDate() + n)
  return toISODate(d)
}

/** weekStart: 0=Sunday … 6=Saturday (Egypt default 6). */
export function startOfWeek(s: ISODate, weekStart = 6): ISODate {
  const d = parseISO(s)
  const diff = (d.getDay() - weekStart + 7) % 7
  d.setDate(d.getDate() - diff)
  return toISODate(d)
}

export function startOfMonth(s: ISODate): ISODate {
  return `${s.slice(0, 7)}-01`
}

export function endOfMonth(s: ISODate): ISODate {
  const d = parseISO(startOfMonth(s))
  d.setMonth(d.getMonth() + 1)
  d.setDate(0)
  return toISODate(d)
}

export function startOfYear(s: ISODate): ISODate {
  return `${s.slice(0, 4)}-01-01`
}

export function endOfYear(s: ISODate): ISODate {
  return `${s.slice(0, 4)}-12-31`
}

export type PeriodKind = 'day' | 'week' | 'month' | 'year' | 'custom'

export interface DateRange {
  from: ISODate
  to: ISODate
}

export function periodRange(kind: Exclude<PeriodKind, 'custom'>, anchor: ISODate, weekStart = 6): DateRange {
  switch (kind) {
    case 'day':
      return { from: anchor, to: anchor }
    case 'week': {
      const from = startOfWeek(anchor, weekStart)
      return { from, to: addDays(from, 6) }
    }
    case 'month':
      return { from: startOfMonth(anchor), to: endOfMonth(anchor) }
    case 'year':
      return { from: startOfYear(anchor), to: endOfYear(anchor) }
  }
}

const AR_MONTHS = ['يناير', 'فبراير', 'مارس', 'أبريل', 'مايو', 'يونيو', 'يوليو', 'أغسطس', 'سبتمبر', 'أكتوبر', 'نوفمبر', 'ديسمبر']
const AR_DAYS = ['الأحد', 'الاثنين', 'الثلاثاء', 'الأربعاء', 'الخميس', 'الجمعة', 'السبت']

export function formatDateAr(s: ISODate | null | undefined, withDay = false): string {
  if (!s) return '—'
  const d = parseISO(s)
  const base = `${d.getDate()} ${AR_MONTHS[d.getMonth()]} ${d.getFullYear()}`
  return withDay ? `${AR_DAYS[d.getDay()]}، ${base}` : base
}

export function monthLabelAr(s: ISODate): string {
  const d = parseISO(s)
  return `${AR_MONTHS[d.getMonth()]} ${d.getFullYear()}`
}
