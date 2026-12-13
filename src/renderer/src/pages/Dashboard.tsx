import { useState } from 'react'
import { Link } from 'react-router-dom'
import { AlertTriangle, Banknote, Boxes, Check, Layers, Scissors, ShoppingBag, TrendingUp, Wallet } from 'lucide-react'
import type { Dashboard as DashboardData, FinancialSummary, Paged, SeriesPoint, TailoringOrder, TransactionRow } from '@shared/types'
import { formatEGP, formatMeters, parseEGP, toInputEGP } from '@shared/money'
import { addDays, formatDateAr, today, type DateRange, type PeriodKind } from '@shared/dates'
import { api, notifyChanged, useAsync } from '../lib/api'
import { TX_TYPE_LABEL, TX_TYPE_TONE } from '../lib/labels'
import { Badge, Button, Card, Empty, ErrorBox, Field, Loading, Meters, Modal, Money, NumInput, PageHeader, Stat, Tabs, AnimatedNumber, cx, useAction } from '../components/ui'
import { FinanceChart } from '../components/Chart'
import { PERIOD_TABS, PeriodInputs, autoBucket, resolvePeriod } from '../components/Period'

export function Dashboard({ weekStart }: { weekStart: number }) {
  const now = today()
  const [kind, setKind] = useState<PeriodKind>('day')
  const [delivering, setDelivering] = useState<TailoringOrder | null>(null)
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
            sub={
              data.pendingDeposits.orderCount > 0
                ? `على ${data.pendingDeposits.orderCount} طلب مفتوح · إجمالي المتبقي ${formatEGP(data.pendingDeposits.remaining)}`
                : 'لا توجد طلبات مفتوحة'
            }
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
                <li key={o.id} className="flex items-center justify-between gap-2 px-4 py-2.5">
                  <div className="min-w-0">
                    <div className="truncate font-semibold">
                      {o.order_no} · {o.customer_name ?? 'عميل'}
                    </div>
                    <div className={o.due_date! < today() ? 'text-xs font-semibold text-red-600' : 'text-xs text-ink-400'}>
                      التسليم: {formatDateAr(o.due_date)}
                      {o.remaining > 0 && <span className="mr-1.5 text-amber-700">· متبقي {formatEGP(o.remaining)}</span>}
                    </div>
                    {(o.customer_open_orders ?? 0) > 1 && (o.customer_remaining ?? 0) > o.remaining && (
                      <div className="mt-0.5 text-[11px] font-semibold text-amber-700">
                        إجمالي متبقي العميل: {formatEGP(o.customer_remaining)} ({o.customer_open_orders} طلبات مفتوحة)
                      </div>
                    )}
                  </div>
                  <Button size="sm" variant="primary" icon={<Check className="size-3.5" />} onClick={() => setDelivering(o)}>
                    تم التسليم
                  </Button>
                </li>
              ))}
            </ul>
          )}
          {data.pendingDeposits.undatedCount > 0 && (
            <div className="flex items-center justify-between gap-2 border-t border-amber-200/80 bg-amber-50/70 px-4 py-2.5 text-xs text-amber-900">
              <span>
                يوجد <b>{data.pendingDeposits.undatedCount}</b> طلب مفتوح بدون تاريخ تسليم
                {data.pendingDeposits.undatedRemaining > 0 && <> · متبقي <b>{formatEGP(data.pendingDeposits.undatedRemaining)}</b></>}
              </span>
              <Link to="/tailoring" className="shrink-0 font-bold text-navy-700 hover:underline">
                عرضها
              </Link>
            </div>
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

      {delivering && <DeliverOrderModal order={delivering} onClose={() => setDelivering(null)} />}
    </>
  )
}

function DeliverOrderModal({ order, onClose }: { order: TailoringOrder; onClose: () => void }) {
  const remaining = Math.max(0, order.remaining)
  const [amountText, setAmountText] = useState(() => (remaining > 0 ? toInputEGP(remaining) : '0'))
  const [err, setErr] = useState<string | null>(null)
  const { busy, run } = useAction()

  const parsed = amountText.trim() === '' ? 0 : parseEGP(amountText)
  const invalid = remaining > 0 && (parsed === null || parsed < 0 || parsed > remaining)
  const afterRemaining = parsed !== null && parsed >= 0 && parsed <= remaining ? remaining - parsed : remaining

  const confirmDeliver = () => {
    if (remaining > 0) {
      if (parsed === null || parsed < 0) {
        setErr('اكتب مبلغ صحيح (صفر أو أكتر)')
        return
      }
      if (parsed > remaining) {
        setErr(`المبلغ المحصّل أكبر من المتبقي (${formatEGP(remaining)})`)
        return
      }
    }
    setErr(null)
    const collected = remaining > 0 ? (parsed ?? 0) : 0
    const now = today()
    let effDate = now < order.order_date ? order.order_date : now
    if (order.completed_date && effDate < order.completed_date) effDate = order.completed_date

    void run(async () => {
      if (order.status !== 'DELIVERED') {
        await api('tailoring.status', { id: order.id, status: 'DELIVERED', date: effDate })
      }
      if (collected > 0) {
        await api('tailoring.payment', {
          id: order.id,
          date: effDate,
          kind: 'PAYMENT',
          amount: collected,
          note: collected === remaining ? 'سداد الباقي عند التسليم' : 'دفعة عند التسليم'
        })
      }
      notifyChanged()
      onClose()
    }, collected === remaining && remaining > 0 ? `تم تسليم الطلب ${order.order_no} وسداد المتبقي بالكامل` : `تم تسليم الطلب ${order.order_no}`)
  }

  return (
    <Modal
      open
      onClose={onClose}
      width="max-w-md"
      title={`تأكيد تسليم الطلب ${order.order_no}`}
      footer={
        <>
          <Button onClick={onClose} disabled={busy}>
            تراجع
          </Button>
          <Button variant="primary" loading={busy} disabled={invalid} icon={<Check className="size-4" />} onClick={confirmDeliver} autoFocus>
            تأكيد التسليم
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <div className="rounded-2xl border border-ink-100 bg-ink-50/70 p-3.5 text-sm">
          <div className="font-bold text-ink-900">{order.customer_name ?? 'عميل'}</div>
          <div className="mt-2 grid grid-cols-3 gap-2 text-xs">
            <div>
              <div className="text-ink-400">الإجمالي</div>
              <div className="mt-0.5 font-bold text-ink-800 num">{formatEGP(order.suit_price)}</div>
            </div>
            <div>
              <div className="text-ink-400">المدفوع</div>
              <div className="mt-0.5 font-bold text-emerald-700 num">{formatEGP(order.paid)}</div>
            </div>
            <div>
              <div className="text-ink-400">المتبقي</div>
              <div className={cx('mt-0.5 font-bold num', remaining > 0 ? 'text-amber-700' : 'text-emerald-700')}>{formatEGP(remaining)}</div>
            </div>
          </div>
        </div>

        {remaining > 0 ? (
          <Field
            label="المبلغ المحصّل عند التسليم"
            error={err ?? (invalid ? `لازم يكون بين 0 و ${formatEGP(remaining)}` : undefined)}
            hint={
              afterRemaining === 0
                ? 'سداد كامل — المتبقي على العميل هيصبح صفر.'
                : `دفعة جزئية — هيفضل متبقي على العميل ${formatEGP(afterRemaining)}.`
            }
          >
            <NumInput suffix="ج.م" value={amountText} onChange={(e) => (setAmountText(e.target.value), setErr(null))} />
          </Field>
        ) : (
          <div className="rounded-2xl border border-emerald-200 bg-emerald-50/80 px-3.5 py-2.5 text-sm font-semibold text-emerald-800">
            الطلب مدفوع بالكامل — لا يوجد متبقي على العميل.
          </div>
        )}
      </div>
    </Modal>
  )
}
