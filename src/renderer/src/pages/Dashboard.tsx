import { Link } from 'react-router-dom'
import { AlertTriangle, Banknote, Boxes, Layers, Scissors, ShoppingBag, TrendingUp, Wallet } from 'lucide-react'
import type { Dashboard as DashboardData } from '@shared/types'
import { formatEGP, formatMeters } from '@shared/money'
import { formatDateAr, today } from '@shared/dates'
import { api, useAsync } from '../lib/api'
import { STATUS_LABEL, STATUS_TONE, TX_TYPE_LABEL, TX_TYPE_TONE } from '../lib/labels'
import { Badge, Card, Empty, ErrorBox, Loading, Meters, Money, PageHeader, Stat } from '../components/ui'
import { FinanceChart } from '../components/Chart'

export function Dashboard() {
  const { data, error, loading } = useAsync(() => api<DashboardData>('dashboard.get'), [])
  if (error) return <ErrorBox>{error}</ErrorBox>
  if (loading && !data) return <Loading />
  if (!data) return null
  const t = data.today
  const m = data.month
  return (
    <>
      <PageHeader title="لوحة التحكم" subtitle={`ملخص اليوم — ${formatDateAr(today(), true)}`} />

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-3 xl:grid-cols-5">
        <Stat label="إيرادات اليوم" value={formatEGP(t.totalRevenue)} icon={<Banknote className="size-4" />} sub={`قماش ${formatEGP(t.salesRevenue)} · تفصيل ${formatEGP(t.tailoringRevenue)}`} />
        <Stat label="ربح بيع القماش" value={formatEGP(t.salesProfit)} tone="navy" icon={<ShoppingBag className="size-4" />} sub={`${t.salesCount} فاتورة · ${formatMeters(t.salesQty)}`} />
        <Stat label="ربح التفصيل" value={formatEGP(t.tailoringProfit)} tone="brand" icon={<Scissors className="size-4" />} sub={`${t.tailoringCount} بدلة مكتملة`} />
        <Stat label="مصروفات اليوم" value={formatEGP(t.expenses)} tone="bad" icon={<Wallet className="size-4" />} sub={`${t.expensesCount} مصروف`} />
        <Stat
          label="صافي ربح اليوم"
          value={formatEGP(t.netProfit)}
          tone={t.netProfit >= 0 ? 'good' : 'bad'}
          icon={<TrendingUp className="size-4" />}
          sub={t.inventoryAdjustments ? `يشمل تسويات جرد ${formatEGP(t.inventoryAdjustments)}` : 'قماش + تفصيل − مصروفات'}
        />
      </div>

      <div className="mt-4 grid grid-cols-2 gap-4 lg:grid-cols-3 xl:grid-cols-5">
        <Stat label="قيمة مخزون القماش (بالتكلفة)" value={formatEGP(data.inventory.totalValue)} icon={<Boxes className="size-4" />} sub={`${data.inventory.fabricCount} صنف`} />
        <Stat
          label="إجمالي الأمتار في المخزن"
          value={formatMeters(data.inventory.totalQty)}
          icon={<Layers className="size-4" />}
          sub={data.inventory.reservedQty ? `منها ${formatMeters(data.inventory.reservedQty)} محجوزة للتفصيل` : 'لا توجد كميات محجوزة'}
        />
        <Stat label="إيرادات الشهر" value={formatEGP(m.totalRevenue)} sub={`من ${formatDateAr(m.from)}`} />
        <Stat label="مصروفات الشهر" value={formatEGP(m.expenses)} tone="bad" icon={<Wallet className="size-4" />} sub={`${m.expensesCount} مصروف منذ ${formatDateAr(m.from)}`} />
        <Stat label="صافي ربح الشهر" value={formatEGP(m.netProfit)} tone={m.netProfit >= 0 ? 'good' : 'bad'} icon={<TrendingUp className="size-4" />} sub="إيرادات الشهر − التكاليف − المصروفات" />
      </div>

      <div className="mt-4 grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Card title="آخر 30 يوم" className="xl:col-span-2">
          <FinanceChart data={data.last30} bucket="day" />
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
        <Card title="آخر المعاملات" className="xl:col-span-2" pad={false} actions={<Link to="/transactions" className="text-xs font-semibold text-navy-600 hover:underline">السجل الكامل</Link>}>
          {data.recent.length === 0 ? (
            <Empty>لم تسجل أي معاملات بعد</Empty>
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
                {data.recent.map((r) => (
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
