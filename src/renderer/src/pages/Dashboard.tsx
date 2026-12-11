import { useState } from 'react'
import { Link } from 'react-router-dom'
import { AlertTriangle, Banknote, Boxes, Layers, Scissors, ShoppingBag, TrendingUp, Wallet } from 'lucide-react'
import type { Dashboard as DashboardData, FinancialSummary, Paged, SeriesPoint, TransactionRow } from '@shared/types'
import { formatEGP, formatMeters } from '@shared/money'
import { addDays, formatDateAr, today, type DateRange, type PeriodKind } from '@shared/dates'
import { api, useAsync } from '../lib/api'
import { STATUS_LABEL, STATUS_TONE, TX_TYPE_LABEL, TX_TYPE_TONE } from '../lib/labels'
import { Badge, Button, Card, Empty, ErrorBox, Loading, Meters, Money, PageHeader, Stat, Tabs, AnimatedNumber, cx } from '../components/ui'
import { FinanceChart } from '../components/Chart'
import { PERIOD_TABS, PeriodInputs, autoBucket, resolvePeriod } from '../components/Period'

export function Dashboard({ weekStart }: { weekStart: number }) {
  const now = today()
  const [kind, setKind] = useState<PeriodKind>('day')
  // null = follow today, so a screen left open past midnight moves to the new day
  const [picked, setPicked] = useState<string | null>(null)
  const [custom, setCustom] = useState<DateRange>({ from: addDays(now, -29), to: now })
  const anchor = picked ?? now
  const range = resolvePeriod(kind, anchor, custom, weekStart)
  const valid = !!range.from && !!range.to && range.from <= range.to
  const isToday = kind === 'day' && anchor === now
  const q = valid ? range : { from: now, to: now }
  // one day alone makes no chart: show the 30 days ending on it
  const chartRange = kind === 'day' ? { from: addDays(q.to, -29), to: q.to } : q
  const bucket = autoBucket(chartRange)
  const period = useAsync(
    async () => {
      const [summary, series, tx] = await Promise.all([
        api<FinancialSummary>('reports.summary', q),
        api<SeriesPoint[]>('reports.series', { ...chartRange, bucket }),
        // today's view keeps the latest transactions whatever their date
        api<Paged<TransactionRow>>('reports.transactions', { ...(isToday ? {} : q), page: 1, pageSize: 8 })
      ])
      return { summary, series, bucket, recent: tx.rows }
    },
    [q.from, q.to, chartRange.from, bucket, isToday]
  )
  const { data, error, loading } = useAsync(() => api<DashboardData>('dashboard.get'), [])
  if (error) return <ErrorBox>{error}</ErrorBox>
  if (loading && !data) return <Loading />
  if (!data) return null
  const p = period.data
  const t = p?.summary
  const span = isToday ? 'اليوم' : 'الفترة'
  const rangeText = range.from === range.to ? formatDateAr(range.from, true) : `${formatDateAr(range.from)} — ${formatDateAr(range.to)}`
  const dim = cx('transition-opacity', period.loading && 'opacity-50')
  const problem = !valid ? 'اختار تاريخ بداية ونهاية صحيحين، والبداية قبل النهاية' : period.error
  const m = data.month
  return (
    <>
      <div className="greeting-in mb-4 flex items-center gap-3">
        <span aria-hidden="true" className="h-8 w-1 rounded-full bg-gradient-to-b from-brand-500 to-brand-300" />
        <div className="text-[26px] font-bold tracking-tight text-navy-900">
          تعظيم سلام للمعلم يوسف
        </div>
      </div>

      <PageHeader title="لوحة التحكم" subtitle={`ملخص ${span} — ${rangeText}`} />

      <Card className="mb-4">
        <div className="flex flex-wrap items-center gap-3">
          <Tabs value={kind} onChange={setKind} items={PERIOD_TABS} />
          <PeriodInputs kind={kind} anchor={anchor} setAnchor={(v) => setPicked(v === now ? null : v)} custom={custom} setCustom={setCustom} />
          <span className="text-sm text-ink-500">{rangeText}</span>
          {!isToday && (
            <Button
              onClick={() => {
                setKind('day')
                setPicked(null)
              }}
            >
              رجوع لليوم
            </Button>
          )}
        </div>
      </Card>

      {problem ? (
        <ErrorBox>{problem}</ErrorBox>
      ) : !t ? (
        <Loading />
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <div className={cx('contents', dim)}>
            <Stat
              staggerIndex={0}
              label={`تحصيل ${span} (الفلوس الداخلة)`}
              value={<AnimatedNumber value={t.salesRevenue + t.customerPayments} format={formatEGP} />}
              tone="good"
              icon={<Banknote className="size-4" />}
              sub={`قماش ${formatEGP(t.salesRevenue)} · عربون ودفعات ${formatEGP(t.customerPayments)}`}
            />
            <Stat
              staggerIndex={1}
              label={`إيرادات ${span}`}
              value={<AnimatedNumber value={t.totalRevenue} format={formatEGP} />}
              icon={<Banknote className="size-4" />}
              sub={`قماش ${formatEGP(t.salesRevenue)} · تفصيل ${formatEGP(t.tailoringRevenue)}`}
            />
            <Stat
              staggerIndex={2}
              label={`مصروفات ${span}`}
              value={<AnimatedNumber value={t.expenses} format={formatEGP} />}
              tone="bad"
              icon={<Wallet className="size-4" />}
              sub={`${t.expensesCount} مصروف`}
            />
            <Stat
              staggerIndex={3}
              label={`صافي ربح ${span}`}
              value={<AnimatedNumber value={t.netProfit} format={formatEGP} />}
              tone={t.netProfit >= 0 ? 'good' : 'bad'}
              icon={<TrendingUp className="size-4" />}
              sub={t.inventoryAdjustments ? `يشمل تسويات جرد ${formatEGP(t.inventoryAdjustments)}` : 'قماش + تفصيل − مصروفات'}
            />
            <Stat
              staggerIndex={4}
              label="ربح بيع القماش"
              value={<AnimatedNumber value={t.salesProfit} format={formatEGP} />}
              tone="navy"
              icon={<ShoppingBag className="size-4" />}
              sub={`${t.salesCount} فاتورة · ${formatMeters(t.salesQty)}`}
            />
            <Stat
              staggerIndex={5}
              label="ربح التفصيل"
              value={<AnimatedNumber value={t.tailoringProfit} format={formatEGP} />}
              tone="brand"
              icon={<Scissors className="size-4" />}
              sub={`${t.tailoringCount} بدلة مكتملة`}
            />
          </div>
          <Stat
            staggerIndex={6}
            label="عربون قيد التسليم"
            value={<AnimatedNumber value={data.pendingDeposits.amount} format={formatEGP} />}
            tone="brand"
            icon={<Scissors className="size-4" />}
            sub={data.pendingDeposits.orderCount > 0 ? `على ${data.pendingDeposits.orderCount} طلب · متبقي ${formatEGP(data.pendingDeposits.remaining)}` : 'لا يوجد عربون معلق'}
          />
          <Stat
            staggerIndex={7}
            label="قيمة مخزون القماش (بالتكلفة)"
            value={<AnimatedNumber value={data.inventory.totalValue} format={formatEGP} />}
            icon={<Boxes className="size-4" />}
            sub={`${data.inventory.fabricCount} صنف`}
          />
          <Stat
            staggerIndex={8}
            label="إجمالي الأمتار في المخزن"
            value={<AnimatedNumber value={data.inventory.totalQty} format={formatMeters} />}
            icon={<Layers className="size-4" />}
            sub={data.inventory.reservedQty ? `منها ${formatMeters(data.inventory.reservedQty)} محجوزة للتفصيل` : 'لا توجد كميات محجوزة'}
          />
          <Stat
            staggerIndex={9}
            label="إيرادات الشهر الحالي"
            value={<AnimatedNumber value={m.totalRevenue} format={formatEGP} />}
            sub={`من ${formatDateAr(m.from)}`}
          />
          <Stat
            staggerIndex={10}
            label="مصروفات الشهر الحالي"
            value={<AnimatedNumber value={m.expenses} format={formatEGP} />}
            tone="bad"
            icon={<Wallet className="size-4" />}
            sub={`${m.expensesCount} مصروف منذ ${formatDateAr(m.from)}`}
          />
          <Stat
            staggerIndex={11}
            label="صافي ربح الشهر الحالي"
            value={<AnimatedNumber value={m.netProfit} format={formatEGP} />}
            tone={m.netProfit >= 0 ? 'good' : 'bad'}
            icon={<TrendingUp className="size-4" />}
            sub="إيرادات الشهر − التكاليف − المصروفات"
          />
        </div>
      )}

      <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Card title={isToday ? 'آخر 30 يوم' : kind === 'day' ? `30 يوم حتى ${formatDateAr(range.to)}` : 'الإيرادات والأرباح خلال الفترة'} className="xl:col-span-2">
          {problem ? <Empty>—</Empty> : p ? <div className={dim}><FinanceChart data={p.series} bucket={p.bucket} /></div> : <Loading />}
        </Card>
        <Card
          title={
            <span className="flex items-center gap-2">
              طلبات تفصيل قريبة التسليم <Badge tone="brand">{data.openOrdersCount} مفتوح</Badge>
            </span>
          }
          actions={<Link to="/tailoring" className="text-xs font-semibold text-navy-600 hover:underline">كل الطلبات</Link>}
          pad={false}
        >
          {data.dueOrders.length === 0 ? (
            <Empty>لا توجد طلبات مستحقة خلال 3 أيام</Empty>
          ) : (
            <ul className="divide-y divide-ink-100">
              {data.dueOrders.map((o) => (
                <li key={o.id} className="flex items-center justify-between px-4 py-2.5">
                  <div>
                    <div className="font-semibold">
                      {o.order_no} · {o.customer_name ?? 'عميل'}
                    </div>
                    <div className={o.due_date! < today() ? 'text-xs font-semibold text-red-600' : 'text-xs text-ink-400'}>
                      التسليم: {formatDateAr(o.due_date)}
                    </div>
                  </div>
                  <Badge tone={STATUS_TONE[o.status]}>{STATUS_LABEL[o.status]}</Badge>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Card title={isToday ? 'آخر المعاملات' : 'آخر معاملات الفترة'} className="xl:col-span-2" pad={false} actions={<Link to="/transactions" className="text-xs font-semibold text-navy-600 hover:underline">السجل الكامل</Link>}>
          {problem ? (
            <Empty>—</Empty>
          ) : !p ? (
            <Loading />
          ) : p.recent.length === 0 ? (
            <Empty>{isToday ? 'لم تسجل أي معاملات بعد' : 'لا توجد معاملات في الفترة'}</Empty>
          ) : (
            <table className="tbl">
              <thead>
                <tr>
                  <th>التاريخ</th>
                  <th>النوع</th>
                  <th>البيان</th>
                  <th>المبلغ</th>
                  <th>الربح</th>
                </tr>
              </thead>
              <tbody>
                {p.recent.map((r) => (
                  <tr key={`${r.type}-${r.id}`}>
                    <td className="num text-ink-500">{r.business_date}</td>
                    <td>
                      <Badge tone={TX_TYPE_TONE[r.type]}>{TX_TYPE_LABEL[r.type]}</Badge>
                    </td>
                    <td className="max-w-[380px] truncate">{r.description}</td>
                    <td>
                      <Money v={r.amount} />
                    </td>
                    <td>{r.type === 'PURCHASE' || r.type === 'PAYMENT' ? <span className="text-ink-300">—</span> : <Money v={r.profit} colored />}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
        <Card
          title={
            <span className="flex items-center gap-2">
              <AlertTriangle className="size-4 text-amber-500" /> أصناف أوشكت على النفاد
            </span>
          }
          pad={false}
        >
          {data.lowStock.length === 0 ? (
            <Empty>كل الأصناف فوق حد الطلب</Empty>
          ) : (
            <ul className="divide-y divide-ink-100">
              {data.lowStock.map((f) => (
                <li key={f.id} className="flex items-center justify-between px-4 py-2.5">
                  <div>
                    <div className="font-semibold">{f.name}</div>
                    <div className="text-xs text-ink-400">
                      {f.sku} · حد الطلب {formatMeters(f.low_stock_qty)}
                    </div>
                  </div>
                  <Meters v={f.available_qty} className="font-bold text-amber-600" />
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
    </>
  )
}
