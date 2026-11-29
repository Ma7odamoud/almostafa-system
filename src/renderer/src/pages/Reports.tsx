import { useMemo, useState } from 'react'
import { FileDown, FileSpreadsheet, GitCompare } from 'lucide-react'
import type { CategoryTotal, FabricPerformance, FinancialSummary, Lookup, Paged, SeriesPoint, TailoringPerformance, TransactionRow } from '@shared/types'
import { formatEGP, formatMeters, percent } from '@shared/money'
import { addDays, formatDateAr, periodRange, today, type DateRange } from '@shared/dates'
import { api, useAsync } from '../lib/api'
import { TX_TYPE_LABEL, TX_TYPE_TONE } from '../lib/labels'
import { Badge, Button, Card, Empty, ErrorBox, Input, Loading, Meters, Money, PageHeader, Pagination, Select, Stat, Tabs, cx, useAction } from '../components/ui'
import { DonutChart, FinanceChart } from '../components/Chart'

type Kind = 'day' | 'week' | 'month' | 'year' | 'custom'
type Bucket = 'day' | 'week' | 'month' | 'year'

function resolve(kind: Kind, anchor: string, custom: DateRange, weekStart: number): DateRange {
  return kind === 'custom' ? custom : periodRange(kind, anchor, weekStart)
}

function autoBucket(r: DateRange): Bucket {
  const days = (new Date(r.to).getTime() - new Date(r.from).getTime()) / 86400000 + 1
  if (days <= 62) return 'day'
  if (days <= 200) return 'week'
  if (days <= 1100) return 'month'
  return 'year'
}

const TITLES: Record<Kind, string> = { day: 'التقرير اليومي', week: 'التقرير الأسبوعي', month: 'التقرير الشهري', year: 'التقرير السنوي', custom: 'تقرير فترة مخصصة' }

export function Reports({ weekStart }: { weekStart: number }) {
  const [kind, setKind] = useState<Kind>('month')
  const [anchor, setAnchor] = useState(today())
  const [custom, setCustom] = useState<DateRange>({ from: addDays(today(), -29), to: today() })
  const [compare, setCompare] = useState(false)
  const [anchorB, setAnchorB] = useState(() => {
    const d = new Date()
    d.setMonth(d.getMonth() - 1)
    return d.toISOString().slice(0, 10)
  })
  const [customB, setCustomB] = useState<DateRange>({ from: addDays(today(), -59), to: addDays(today(), -30) })
  const range = useMemo(() => resolve(kind, anchor, custom, weekStart), [kind, anchor, custom, weekStart])
  const rangeB = useMemo(() => resolve(kind, anchorB, customB, weekStart), [kind, anchorB, customB, weekStart])
  const bucket = autoBucket(range)
  const valid = range.from <= range.to

  return (
    <>
      <PageHeader
        title="التقارير المالية"
        subtitle="كل الأرقام محسوبة من المعاملات المسجلة بقيمها وقت حدوثها"
        actions={
          <>
            <Button icon={<GitCompare className="size-4" />} variant={compare ? 'primary' : 'secondary'} onClick={() => setCompare(!compare)}>
              مقارنة فترتين
            </Button>
            <ExportButtons range={range} bucket={bucket} title={TITLES[kind]} disabled={!valid} />
          </>
        }
      />
      <Card className="mb-5">
        <div className="flex flex-wrap items-center gap-3">
          <Tabs
            value={kind}
            onChange={setKind}
            items={[
              { value: 'day', label: 'يومي' },
              { value: 'week', label: 'أسبوعي' },
              { value: 'month', label: 'شهري' },
              { value: 'year', label: 'سنوي' },
              { value: 'custom', label: 'فترة مخصصة' }
            ]}
          />
          <PeriodInputs kind={kind} anchor={anchor} setAnchor={setAnchor} custom={custom} setCustom={setCustom} />
          <span className="text-sm text-ink-500">
            {formatDateAr(range.from)} — {formatDateAr(range.to)}
          </span>
        </div>
        {compare && (
          <div className="mt-3 flex flex-wrap items-center gap-3 border-t border-ink-100 pt-3">
            <span className="text-sm font-semibold text-ink-600">قارن مع:</span>
            <PeriodInputs kind={kind} anchor={anchorB} setAnchor={setAnchorB} custom={customB} setCustom={setCustomB} />
            <span className="text-sm text-ink-500">
              {formatDateAr(rangeB.from)} — {formatDateAr(rangeB.to)}
            </span>
          </div>
        )}
      </Card>
      {!valid ? <ErrorBox>تاريخ البداية بعد تاريخ النهاية</ErrorBox> : compare ? <Comparison a={range} b={rangeB} /> : <PeriodReport range={range} bucket={bucket} />}
    </>
  )
}

function PeriodInputs({ kind, anchor, setAnchor, custom, setCustom }: { kind: Kind; anchor: string; setAnchor: (v: string) => void; custom: DateRange; setCustom: (r: DateRange) => void }) {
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

function ExportButtons({ range, bucket, title, disabled }: { range: DateRange; bucket: Bucket; title: string; disabled?: boolean }) {
  const { busy, run } = useAction()
  const go = (format: 'xlsx' | 'pdf') =>
    run(async () => {
      const p = await api<string | null>('export.report', { ...range, bucket, title, format })
      if (!p) throw new Error('تم إلغاء الحفظ')
      return p
    }, 'تم حفظ التقرير')
  return (
    <>
      <Button icon={<FileSpreadsheet className="size-4" />} loading={busy} disabled={disabled} onClick={() => go('xlsx')}>
        Excel
      </Button>
      <Button icon={<FileDown className="size-4" />} loading={busy} disabled={disabled} onClick={() => go('pdf')}>
        PDF
      </Button>
    </>
  )
}

function PeriodReport({ range, bucket }: { range: DateRange; bucket: Bucket }) {
  const [typeId, setTypeId] = useState('')
  const sum = useAsync(() => api<FinancialSummary>('reports.summary', range), [range.from, range.to])
  const series = useAsync(() => api<SeriesPoint[]>('reports.series', { ...range, bucket }), [range.from, range.to, bucket])
  const types = useAsync(() => api<Lookup[]>('types.list'), [])
  const fabrics = useAsync(() => api<FabricPerformance[]>('reports.fabrics', { ...range, typeId: typeId ? Number(typeId) : null }), [range.from, range.to, typeId])
  const cats = useAsync(() => api<CategoryTotal[]>('reports.categories', range), [range.from, range.to])
  const tail = useAsync(() => api<TailoringPerformance>('reports.tailoring', range), [range.from, range.to])
  if (sum.error) return <ErrorBox>{sum.error}</ErrorBox>
  if (!sum.data) return <Loading />
  const s = sum.data
  return (
    <>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-3 xl:grid-cols-5">
        <Stat label="إجمالي الإيرادات" value={formatEGP(s.totalRevenue)} sub={`قماش ${formatEGP(s.salesRevenue)} · تفصيل ${formatEGP(s.tailoringRevenue)}`} />
        <Stat label="ربح بيع القماش" value={formatEGP(s.salesProfit)} tone="navy" sub={`هامش ${percent(s.salesProfit, s.salesRevenue)} · ${formatMeters(s.salesQty)}`} />
        <Stat label="ربح التفصيل" value={formatEGP(s.tailoringProfit)} tone="brand" sub={`${s.tailoringCount} بدلة · هامش ${percent(s.tailoringProfit, s.tailoringRevenue)}`} />
        <Stat label="المصروفات" value={formatEGP(s.expenses)} tone="bad" sub={`${s.expensesCount} مصروف`} />
        <Stat label="صافي الربح" value={formatEGP(s.netProfit)} tone={s.netProfit >= 0 ? 'good' : 'bad'} sub={`هامش ${percent(s.netProfit, s.totalRevenue)}`} />
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Card title="قائمة الدخل" pad={false}>
          <IncomeStatement s={s} />
        </Card>
        <Card title="الإيرادات والأرباح حسب الفترة" className="xl:col-span-2">
          {series.data ? <FinanceChart data={series.data} bucket={bucket} height={330} /> : <Loading />}
        </Card>
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Card
          title="أداء الأقمشة"
          className="xl:col-span-2"
          pad={false}
          actions={
            <Select className="h-8 w-40 text-[13px]" value={typeId} onChange={(e) => setTypeId(e.target.value)}>
              <option value="">كل الأنواع</option>
              {types.data?.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </Select>
          }
        >
          {!fabrics.data ? (
            <Loading />
          ) : fabrics.data.length === 0 ? (
            <Empty>لا توجد حركة أقمشة في الفترة</Empty>
          ) : (
            <div className="max-h-[380px] overflow-y-auto">
              <table className="tbl">
                <thead>
                  <tr>
                    <th>القماش</th>
                    <th>مباع</th>
                    <th>الإيراد</th>
                    <th>التكلفة</th>
                    <th>الربح</th>
                    <th>الهامش</th>
                    <th>للتفصيل</th>
                  </tr>
                </thead>
                <tbody>
                  {fabrics.data.map((f) => (
                    <tr key={f.fabric_id}>
                      <td>
                        <div className="font-semibold">{f.name}</div>
                        <div className="text-xs text-ink-400">
                          {f.sku}
                          {f.type_name ? ` · ${f.type_name}` : ''}
                        </div>
                      </td>
                      <td><Meters v={f.sold_qty} /></td>
                      <td><Money v={f.revenue} /></td>
                      <td className="text-ink-500"><Money v={f.cost} /></td>
                      <td><Money v={f.profit} colored /></td>
                      <td className="num">{f.revenue ? `${(f.margin / 100).toFixed(1)}%` : '—'}</td>
                      <td>{f.tailoring_qty ? <Meters v={f.tailoring_qty} /> : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
        <Card title="المصروفات حسب البند">
          {!cats.data ? <Loading /> : cats.data.length === 0 ? <Empty>لا توجد مصروفات</Empty> : <DonutChart items={cats.data.map((c) => ({ name: c.name, value: c.amount }))} />}
        </Card>
      </div>

      {tail.data && (
        <Card title="أداء التفصيل" className="mt-4">
          <div className="grid grid-cols-2 gap-4 md:grid-cols-4 xl:grid-cols-7">
            <MiniStat label="بدل مكتملة" value={String(tail.data.recognizedCount)} />
            <MiniStat label="إيراد التفصيل" value={formatEGP(tail.data.revenue)} />
            <MiniStat label="تكلفة القماش" value={formatEGP(tail.data.fabricCost)} />
            <MiniStat label="الترزي والإضافات" value={formatEGP(tail.data.tailoringCost)} />
            <MiniStat label="صافي الربح" value={formatEGP(tail.data.profit)} />
            <MiniStat label="متوسط ربح البدلة" value={formatEGP(tail.data.avgProfit)} />
            <MiniStat label="طلبات مفتوحة الآن" value={`${tail.data.openCount} (${formatEGP(tail.data.openValue)})`} />
          </div>
        </Card>
      )}

      <PeriodTransactions range={range} />
    </>
  )
}

function MiniStat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-ink-50 p-3">
      <div className="text-xs text-ink-500">{label}</div>
      <div className="num mt-1 text-right font-bold">{value}</div>
    </div>
  )
}

function IncomeStatement({ s }: { s: FinancialSummary }) {
  const Row = ({ label, v, strong, indent, muted }: { label: string; v: number; strong?: boolean; indent?: boolean; muted?: boolean }) => (
    <tr className={cx(strong && 'bg-ink-50 font-bold', muted && 'text-ink-400')}>
      <td className={indent ? 'pr-8' : ''}>{label}</td>
      <td className="text-left">
        <Money v={v} colored={strong} />
      </td>
    </tr>
  )
  return (
    <table className="tbl text-[13px]">
      <tbody>
        <Row label="مبيعات القماش" v={s.salesRevenue} />
        <Row label="(−) تكلفة القماش المباع" v={-s.salesCost} indent />
        <Row label="مجمل ربح القماش" v={s.salesProfit} strong />
        <Row label="إيراد التفصيل" v={s.tailoringRevenue} />
        <Row label="(−) تكلفة قماش التفصيل" v={-s.tailoringFabricCost} indent />
        <Row label="(−) الترزي والإضافات" v={-s.tailoringCost} indent />
        <Row label="صافي ربح التفصيل" v={s.tailoringProfit} strong />
        <Row label="(−) المصروفات التشغيلية" v={-s.expenses} />
        {s.inventoryAdjustments !== 0 && <Row label="(±) تسويات الجرد" v={s.inventoryAdjustments} />}
        <Row label="صافي الربح" v={s.netProfit} strong />
        <Row label="للعلم: مشتريات قماش (أُضيفت للمخزن)" v={s.purchasesTotal} muted />
        <Row label="للعلم: مدفوعات عملاء التفصيل" v={s.customerPayments} muted />
      </tbody>
    </table>
  )
}

function PeriodTransactions({ range }: { range: DateRange }) {
  const [page, setPage] = useState(1)
  const [type, setType] = useState('')
  const tx = useAsync(() => api<Paged<TransactionRow>>('reports.transactions', { ...range, page, pageSize: 25, types: type ? [type] : null }), [range.from, range.to, page, type])
  return (
    <Card
      title="معاملات الفترة"
      className="mt-4"
      pad={false}
      actions={
        <Select className="h-8 w-40 text-[13px]" value={type} onChange={(e) => (setType(e.target.value), setPage(1))}>
          <option value="">كل الأنواع</option>
          {Object.entries(TX_TYPE_LABEL).map(([k, v]) => (
            <option key={k} value={k}>
              {v}
            </option>
          ))}
        </Select>
      }
    >
      {!tx.data ? (
        <Loading />
      ) : tx.data.rows.length === 0 ? (
        <Empty>لا توجد معاملات</Empty>
      ) : (
        <>
          <TxTable rows={tx.data.rows} />
          <Pagination page={page} pageSize={25} total={tx.data.total} onPage={setPage} />
        </>
      )}
    </Card>
  )
}

export function TxTable({ rows, onOpen }: { rows: TransactionRow[]; onOpen?: (r: TransactionRow) => void }) {
  return (
    <table className="tbl">
      <thead>
        <tr>
          <th>التاريخ</th>
          <th>النوع</th>
          <th>المستند</th>
          <th>البيان</th>
          <th>المبلغ</th>
          <th>التكلفة</th>
          <th>الأثر على الربح</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => (
          <tr key={`${r.type}-${r.id}`} className={onOpen ? 'clickable' : ''} onClick={() => onOpen?.(r)}>
            <td className="num text-ink-500">{r.business_date}</td>
            <td>
              <Badge tone={TX_TYPE_TONE[r.type]}>{TX_TYPE_LABEL[r.type]}</Badge>
              {r.is_reversal && <Badge tone="amber">إلغاء</Badge>}
              {r.is_reversed && <Badge tone="red">ملغاة</Badge>}
            </td>
            <td className="num font-semibold">{r.doc_no}</td>
            <td className="max-w-[420px] truncate" title={r.description}>
              {r.description}
            </td>
            <td><Money v={r.amount} /></td>
            <td className="text-ink-500">{r.cost ? <Money v={r.cost} /> : '—'}</td>
            <td>{r.type === 'PURCHASE' || r.type === 'PAYMENT' ? <span className="text-xs text-ink-300">لا يؤثر</span> : <Money v={r.profit} colored />}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

function Comparison({ a, b }: { a: DateRange; b: DateRange }) {
  const res = useAsync(() => api<{ a: FinancialSummary; b: FinancialSummary }>('reports.compare', { a, b }), [a.from, a.to, b.from, b.to])
  if (res.error) return <ErrorBox>{res.error}</ErrorBox>
  if (!res.data) return <Loading />
  const { a: A, b: B } = res.data
  const rows: [string, keyof FinancialSummary, boolean][] = [
    ['مبيعات القماش', 'salesRevenue', true],
    ['أمتار مباعة', 'salesQty', true],
    ['ربح بيع القماش', 'salesProfit', true],
    ['إيراد التفصيل', 'tailoringRevenue', true],
    ['عدد البدل المكتملة', 'tailoringCount', true],
    ['ربح التفصيل', 'tailoringProfit', true],
    ['إجمالي الإيرادات', 'totalRevenue', true],
    ['المصروفات', 'expenses', false],
    ['صافي الربح', 'netProfit', true]
  ]
  const fmt = (k: keyof FinancialSummary, v: number) => (k === 'salesQty' ? formatMeters(v) : k === 'tailoringCount' ? String(v) : formatEGP(v))
  return (
    <Card title="مقارنة الفترتين" pad={false}>
      <table className="tbl">
        <thead>
          <tr>
            <th>البند</th>
            <th>
              الفترة الأولى
              <div className="font-normal">{formatDateAr(A.from)} — {formatDateAr(A.to)}</div>
            </th>
            <th>
              الفترة الثانية
              <div className="font-normal">{formatDateAr(B.from)} — {formatDateAr(B.to)}</div>
            </th>
            <th>الفرق</th>
            <th>التغير %</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([label, k, upIsGood]) => {
            const va = A[k] as number
            const vb = B[k] as number
            const diff = va - vb
            const good = diff === 0 ? null : diff > 0 === upIsGood
            return (
              <tr key={k} className={k === 'netProfit' ? 'bg-ink-50 font-bold' : ''}>
                <td>{label}</td>
                <td className="num">{fmt(k, va)}</td>
                <td className="num">{fmt(k, vb)}</td>
                <td className={cx('num', good === true && 'text-emerald-700', good === false && 'text-red-600')}>
                  {diff > 0 ? '+' : ''}
                  {fmt(k, diff)}
                </td>
                <td className={cx('num', good === true && 'text-emerald-700', good === false && 'text-red-600')}>{vb ? `${diff > 0 ? '+' : ''}${((diff / Math.abs(vb)) * 100).toFixed(1)}%` : '—'}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </Card>
  )
}
