import { useMemo, useState } from 'react'
import { Award, Banknote, Layers, Package, TrendingUp } from 'lucide-react'
import type { FabricRankingRow } from '@shared/types'
import { addDays, formatDateAr, startOfMonth, today, type DateRange } from '@shared/dates'
import { formatEGP, formatMeters } from '@shared/money'
import { api, useAsync } from '../lib/api'
import { AnimatedNumber, Badge, Card, Empty, ErrorBox, Input, Loading, Meters, Money, PageHeader, Stat, Tabs, cx } from '../components/ui'
import { TopFabricsBarChart, type FabricMetric } from '../components/Chart'

type StatsPeriod = 'month' | 'last30' | 'year' | 'all' | 'custom'

const PERIOD_OPTIONS: { value: StatsPeriod; label: string }[] = [
  { value: 'month', label: 'الشهر الحالي' },
  { value: 'last30', label: 'آخر 30 يوم' },
  { value: 'year', label: 'السنة الحالية' },
  { value: 'all', label: 'الكل' },
  { value: 'custom', label: 'فترة مخصصة' }
]

const METRIC_OPTIONS: { value: FabricMetric; label: string }[] = [
  { value: 'qty', label: 'الأمتار المباعة' },
  { value: 'revenue', label: 'إجمالي المبيعات' },
  { value: 'profit', label: 'الربح' }
]

function resolveStatsRange(period: StatsPeriod, custom: DateRange, now: string): { from: string | null; to: string | null } {
  if (period === 'all') return { from: null, to: null }
  if (period === 'month') return { from: startOfMonth(now), to: now }
  if (period === 'last30') return { from: addDays(now, -29), to: now }
  if (period === 'year') return { from: `${now.slice(0, 4)}-01-01`, to: now }
  return { from: custom.from || null, to: custom.to || null }
}

function metricValue(row: FabricRankingRow, metric: FabricMetric): number {
  if (metric === 'qty') return row.total_qty
  if (metric === 'revenue') return row.total_revenue
  return row.profit
}

export function Statistics() {
  const now = today()
  const [period, setPeriod] = useState<StatsPeriod>('month')
  const [metric, setMetric] = useState<FabricMetric>('qty')
  const [custom, setCustom] = useState<DateRange>({ from: addDays(now, -29), to: now })

  const range = resolveStatsRange(period, custom, now)
  const validRange = period !== 'custom' || (!!range.from && !!range.to && range.from <= range.to)

  const stats = useAsync(
    () => (validRange ? api<FabricRankingRow[]>('reports.fabricStats', range) : Promise.resolve([] as FabricRankingRow[])),
    [range.from, range.to, validRange]
  )

  const ranked = useMemo(() => {
    const rows = stats.data ?? []
    return [...rows].sort((a, b) => {
      const diff = metricValue(b, metric) - metricValue(a, metric)
      if (diff !== 0) return diff
      if (b.total_qty !== a.total_qty) return b.total_qty - a.total_qty
      return b.total_revenue - a.total_revenue
    })
  }, [stats.data, metric])

  const totals = useMemo(() => {
    let totalQty = 0
    let totalRevenue = 0
    let totalProfit = 0
    let totalOps = 0
    for (const r of ranked) {
      totalQty += r.total_qty
      totalRevenue += r.total_revenue
      totalProfit += r.profit
      totalOps += r.operations_count
    }
    return { totalQty, totalRevenue, totalProfit, totalOps, count: ranked.length }
  }, [ranked])

  const chartItems = useMemo(
    () =>
      ranked.slice(0, 10).map((r, idx) => ({
        name: r.name,
        value: metricValue(r, metric),
        rank: idx + 1
      })),
    [ranked, metric]
  )

  const rangeLabel =
    period === 'all'
      ? 'كل الفترات'
      : range.from && range.to
        ? `${formatDateAr(range.from)} — ${formatDateAr(range.to)}`
        : 'فترة مخصصة'

  const metricLabel = METRIC_OPTIONS.find((m) => m.value === metric)?.label ?? 'الأمتار المباعة'

  return (
    <>
      <PageHeader
        title="الإحصائيات"
        subtitle={`ترتيب أكثر أنواع الأقمشة مبيعاً واستخداماً في التفصيل — ${rangeLabel}`}
      />

      <Card className="mb-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-3">
            <Tabs value={period} onChange={setPeriod} items={PERIOD_OPTIONS} />
            {period === 'custom' && (
              <div className="flex flex-wrap items-center gap-2">
                <Input type="date" value={custom.from} onChange={(e) => setCustom((c) => ({ ...c, from: e.target.value }))} className="w-40" aria-label="من تاريخ" />
                <span className="text-xs text-ink-400">إلى</span>
                <Input type="date" value={custom.to} onChange={(e) => setCustom((c) => ({ ...c, to: e.target.value }))} className="w-40" aria-label="إلى تاريخ" />
              </div>
            )}
          </div>
          <div className="flex items-center gap-2">
            <span className="text-xs font-semibold text-ink-500">ترتيب حسب:</span>
            <Tabs value={metric} onChange={setMetric} items={METRIC_OPTIONS} />
          </div>
        </div>
      </Card>

      {!validRange ? (
        <ErrorBox>اختار تاريخ بداية ونهاية صحيحين، والبداية قبل النهاية</ErrorBox>
      ) : stats.error ? (
        <ErrorBox>{stats.error}</ErrorBox>
      ) : stats.loading && !stats.data ? (
        <Loading />
      ) : (
        <>
          <div className="mb-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Stat
              staggerIndex={0}
              label="إجمالي الأمتار المباعة والمستخدمة"
              value={<AnimatedNumber value={totals.totalQty} format={formatMeters} />}
              tone="navy"
              icon={<Layers className="size-4" />}
              sub={`على ${totals.totalOps} عملية (قماش + تفصيل)`}
            />
            <Stat
              staggerIndex={1}
              label="إجمالي المبيعات"
              value={<AnimatedNumber value={totals.totalRevenue} format={formatEGP} />}
              tone="brand"
              icon={<Banknote className="size-4" />}
              sub="مبيعات القماش المباشرة + تكلفة قماش التفصيل"
            />
            <Stat
              staggerIndex={2}
              label="إجمالي ربح بيع القماش"
              value={<AnimatedNumber value={totals.totalProfit} format={formatEGP} />}
              tone={totals.totalProfit >= 0 ? 'good' : 'bad'}
              icon={<TrendingUp className="size-4" />}
              sub="صافي ربح مبيعات القماش المباشرة"
            />
            <Stat
              staggerIndex={3}
              label="الأصناف الأكثر حركة"
              value={ranked[0] ? ranked[0].name : '—'}
              icon={<Award className="size-4" />}
              sub={totals.count > 0 ? `من إجمالي ${totals.count} صنف نشط في الفترة` : 'لا توجد مبيعات في هذه الفترة'}
            />
          </div>

          {ranked.length === 0 ? (
            <Card>
              <Empty>لا توجد مبيعات قماش أو طلبات تفصيل في الفترة المختارة</Empty>
            </Card>
          ) : (
            <div className="flex flex-col gap-4">
              <Card
                title={`أفضل ${chartItems.length} أنواع قماش حسب ${metricLabel}`}
                actions={<span className="text-xs text-ink-400">{rangeLabel}</span>}
              >
                <div className={cx('transition-opacity', stats.loading && 'opacity-50')}>
                  <TopFabricsBarChart items={chartItems} metric={metric} />
                </div>
              </Card>

              <Card
                title={
                  <span className="flex items-center gap-2">
                    <Package className="size-4 text-brand-500" />
                    جدول ترتيب أنواع القماش ({ranked.length} صنف)
                  </span>
                }
                pad={false}
              >
                <table className="tbl">
                  <thead>
                    <tr>
                      <th className="w-20">الترتيب</th>
                      <th>نوع القماش</th>
                      <th>الأمتار المباعة</th>
                      <th>عدد العمليات</th>
                      <th>إجمالي المبيعات</th>
                      <th>الربح</th>
                      <th>المتبقي في المخزن</th>
                    </tr>
                  </thead>
                  <tbody>
                    {ranked.map((r, idx) => {
                      const rank = idx + 1
                      const rankTone = rank === 1 ? 'brand' : rank === 2 ? 'navy' : rank === 3 ? 'blue' : 'gray'
                      return (
                        <tr key={r.fabric_id}>
                          <td>
                            <Badge tone={rankTone}>#{rank}</Badge>
                          </td>
                          <td>
                            <div className="font-semibold text-ink-900">{r.name}</div>
                            {r.type_name && <div className="text-xs text-ink-400">{r.type_name}</div>}
                          </td>
                          <td>
                            <Meters v={r.total_qty} className="font-bold text-navy-700" />
                            {(r.sold_qty > 0 || r.tailoring_qty > 0) && (
                              <div className="text-[11px] text-ink-400">
                                {r.sold_qty > 0 && `قماش ${formatMeters(r.sold_qty)}`}
                                {r.sold_qty > 0 && r.tailoring_qty > 0 && ' · '}
                                {r.tailoring_qty > 0 && `تفصيل ${formatMeters(r.tailoring_qty)}`}
                              </div>
                            )}
                          </td>
                          <td className="num font-semibold text-ink-700">{r.operations_count}</td>
                          <td>
                            <Money v={r.total_revenue} className="font-semibold" />
                          </td>
                          <td>
                            <Money v={r.profit} colored />
                          </td>
                          <td>
                            <Meters
                              v={Math.max(0, r.remaining_stock)}
                              className={cx('font-semibold', r.remaining_stock <= 0 ? 'text-red-600' : r.remaining_stock < 1000 ? 'text-amber-600' : 'text-emerald-700')}
                            />
                            {r.reserved_qty > 0 && <div className="text-[11px] text-ink-400">محجوز {formatMeters(r.reserved_qty)}</div>}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </Card>
            </div>
          )}
        </>
      )}
    </>
  )
}
