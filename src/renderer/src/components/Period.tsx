import { periodRange, type DateRange, type PeriodKind } from '@shared/dates'
import { Input } from './ui'

export type Bucket = 'day' | 'week' | 'month' | 'year'

export const PERIOD_TABS: { value: PeriodKind; label: string }[] = [
  { value: 'day', label: 'يومي' },
  { value: 'week', label: 'أسبوعي' },
  { value: 'month', label: 'شهري' },
  { value: 'year', label: 'سنوي' },
  { value: 'custom', label: 'فترة مخصصة' }
]

export function resolvePeriod(kind: PeriodKind, anchor: string, custom: DateRange, weekStart: number): DateRange {
  return kind === 'custom' ? custom : periodRange(kind, anchor, weekStart)
}

export function autoBucket(r: DateRange): Bucket {
  const days = (new Date(r.to).getTime() - new Date(r.from).getTime()) / 86400000 + 1
  if (days <= 62) return 'day'
  if (days <= 200) return 'week'
  if (days <= 1100) return 'month'
  return 'year'
}

export function PeriodInputs({ kind, anchor, setAnchor, custom, setCustom }: { kind: PeriodKind; anchor: string; setAnchor: (v: string) => void; custom: DateRange; setCustom: (r: DateRange) => void }) {
  if (kind === 'custom')
    return (
      <div className="flex items-center gap-2">
        <span className="text-sm text-ink-500">من</span>
        <Input type="date" className="w-40" value={custom.from} onChange={(e) => setCustom({ ...custom, from: e.target.value })} />
        <span className="text-sm text-ink-500">إلى</span>
        <Input type="date" className="w-40" value={custom.to} onChange={(e) => setCustom({ ...custom, to: e.target.value })} />
      </div>
    )
  if (kind === 'month') return <Input type="month" className="w-44" value={anchor.slice(0, 7)} onChange={(e) => e.target.value && setAnchor(`${e.target.value}-01`)} />
  if (kind === 'year')
    return (
      <Input type="number" className="w-28" min={2000} max={2100} value={anchor.slice(0, 4)} onChange={(e) => e.target.value.length === 4 && setAnchor(`${e.target.value}-01-01`)} />
    )
  return <Input type="date" className="w-44" value={anchor} onChange={(e) => e.target.value && setAnchor(e.target.value)} />
}
