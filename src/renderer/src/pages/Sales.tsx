import { useMemo, useState } from 'react'
import { Plus, Printer, Search, Trash2, Undo2 } from 'lucide-react'
import type { Fabric, Lookup, Paged, Sale } from '@shared/types'
import { formatEGP, formatMeters, lineAmount, parseEGP, parseMeters, percent, toInputEGP, wacIssueCost } from '@shared/money'
import { today } from '@shared/dates'
import { api, notifyChanged, useAsync, useDebounced } from '../lib/api'
import { Badge, Button, Card, Empty, Field, Input, Loading, Meters, Modal, Money, Notice, NumInput, PageHeader, Pagination, Select, cx, useAction, useUi } from '../components/ui'
import { FabricPicker } from '../components/FabricPicker'

type Line = { key: number; fabric: Fabric | null; qty: string; price: string }
const newLine = (): Line => ({ key: Date.now() + Math.random(), fabric: null, qty: '', price: '' })

export function Sales() {
  const [open, setOpen] = useState<number | null>(null)
  return (
    <>
      <PageHeader title="مبيعات القماش" subtitle="تسجيل فاتورة بيع — التكلفة تحسب تلقائياً بمتوسط تكلفة المخزون وقت البيع" />
      <SaleForm onSaved={(id) => setOpen(id)} />
      <SalesList onOpen={setOpen} />
      {open && <SaleDetail id={open} onClose={() => setOpen(null)} />}
    </>
  )
}

function SaleForm({ onSaved }: { onSaved: (id: number) => void }) {
  const fabrics = useAsync(() => api<Fabric[]>('fabrics.list', {}), [])
  const [lines, setLines] = useState<Line[]>([newLine()])
  const [date, setDate] = useState(today())
  const [customer, setCustomer] = useState('')
  const [phone, setPhone] = useState('')
  const [notes, setNotes] = useState('')
  const [formKey, setFormKey] = useState(0)
  const { busy, run } = useAction()
  const upd = (key: number, patch: Partial<Line>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)))

  // live preview using the same exact arithmetic as the server (server remains the source of truth)
  const preview = useMemo(() => {
    const pools = new Map<number, { qty: number; value: number }>()
    return lines.map((l) => {
      try {
        if (!l.fabric) return null
        const qty = parseMeters(l.qty)
        const price = parseEGP(l.price)
        if (qty <= 0) return null
        const p = pools.get(l.fabric.id) ?? { qty: l.fabric.stock_qty, value: l.fabric.stock_value }
        pools.set(l.fabric.id, p)
        const revenue = lineAmount(qty, price)
        const over = qty > l.fabric.available_qty
        const cost = !over && qty <= p.qty ? wacIssueCost(p.qty, p.value, qty) : 0
        p.qty -= qty
        p.value -= cost
        return { qty, revenue, cost, profit: revenue - cost, over }
      } catch {
        return null
      }
    })
  }, [lines])
  const tot = preview.reduce((a, p) => (p ? { r: a.r + p.revenue, c: a.c + p.cost, q: a.q + p.qty } : a), { r: 0, c: 0, q: 0 })

  const reset = () => {
    setLines([newLine()])
    setCustomer('')
    setPhone('')
    setNotes('')
    setFormKey((k) => k + 1)
  }

  const save = () =>
    run(async () => {
      const sale = await api<Sale>('sales.create', {
        date,
        customerName: customer || null,
        customerPhone: phone || null,
        notes: notes || null,
        lines: lines
          .filter((l) => l.fabric || l.qty)
          .map((l, i) => {
            if (!l.fabric) throw new Error(`اختر القماش في السطر ${i + 1}`)
            return { fabricId: l.fabric.id, qty: parseMeters(l.qty, `الكمية (سطر ${i + 1})`), unitPrice: parseEGP(l.price, `سعر المتر (سطر ${i + 1})`) }
          })
      })
      notifyChanged()
      fabrics.reload()
      reset()
      onSaved(sale.id)
    }, 'تم تسجيل البيع')

  return (
    <Card title="فاتورة بيع جديدة" className="mb-5">
      <div key={formKey}>
        <table className="tbl table-fixed">
          <colgroup>
            <col className="w-[30%]" />
            <col className="w-[12%]" />
            <col className="w-[14%]" />
            <col className="w-[14%]" />
            <col className="w-[13%]" />
            <col className="w-[13%]" />
            <col className="w-[4%]" />
          </colgroup>
          <thead>
            <tr>
              <th>القماش</th>
              <th>الكمية (متر)</th>
              <th>سعر بيع المتر</th>
              <th>الإجمالي</th>
              <th>التكلفة</th>
              <th>مجمل الربح</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {lines.map((l, i) => {
              const p = preview[i]
              return (
                <tr key={l.key}>
                  <td>
                    <FabricPicker
                      autoFocus={i === 0}
                      fabrics={fabrics.data ?? []}
                      value={l.fabric?.id ?? null}
                      onChange={(f) => upd(l.key, { fabric: f, price: l.price || toInputEGP(f?.default_sell_price) })}
                    />
                    {l.fabric && (
                      <div className="mt-1 text-xs text-ink-400">
                        متاح {formatMeters(l.fabric.available_qty)} · متوسط التكلفة {formatEGP(l.fabric.avg_cost)}/م
                      </div>
                    )}
                  </td>
                  <td>
                    <NumInput value={l.qty} onChange={(e) => upd(l.key, { qty: e.target.value })} className={p?.over ? 'border-red-400' : ''} />
                    {p?.over && <div className="mt-1 text-xs text-red-600">أكبر من المتاح</div>}
                  </td>
                  <td>
                    <NumInput suffix="ج.م" value={l.price} onChange={(e) => upd(l.key, { price: e.target.value })} />
                  </td>
                  <td className="cell-num" title={formatEGP(p?.revenue ?? 0)}><Money v={p?.revenue ?? 0} /></td>
                  <td className="cell-num text-ink-500" title={formatEGP(p?.cost ?? 0)}><Money v={p?.cost ?? 0} /></td>
                  <td className="cell-num" title={formatEGP(p?.profit ?? 0)}>
                    <Money v={p?.profit ?? 0} colored />
                    {p && p.profit < 0 && <div className="text-xs text-red-600">بيع أقل من التكلفة</div>}
                  </td>
                  <td>
                    {lines.length > 1 && <Button size="sm" variant="ghost" icon={<Trash2 className="size-4" />} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))} />}
                  </td>
                </tr>
              )
            })}
          </tbody>
          <tfoot>
            <tr>
              <td>
                <Button size="sm" variant="ghost" icon={<Plus className="size-4" />} onClick={() => setLines((ls) => [...ls, newLine()])}>
                  سطر آخر
                </Button>
              </td>
              <td className="cell-num"><Meters v={tot.q} /></td>
              <td></td>
              <td className="cell-num" title={formatEGP(tot.r)}><Money v={tot.r} /></td>
              <td className="cell-num" title={formatEGP(tot.c)}><Money v={tot.c} /></td>
              <td className="cell-num" title={`${formatEGP(tot.r - tot.c)} (${percent(tot.r - tot.c, tot.r)})`}>
                <Money v={tot.r - tot.c} colored />
                <div className="text-xs font-normal text-ink-400">هامش {percent(tot.r - tot.c, tot.r)}</div>
              </td>
              <td></td>
            </tr>
          </tfoot>
        </table>
        <div className="mt-4 grid grid-cols-2 gap-3 lg:grid-cols-5">
          <Field label="التاريخ">
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </Field>
          <Field label="اسم العميل (اختياري)">
            <Input value={customer} onChange={(e) => setCustomer(e.target.value)} />
          </Field>
          <Field label="الموبايل (اختياري)">
            <Input dir="ltr" value={phone} onChange={(e) => setPhone(e.target.value)} />
          </Field>
          <Field label="ملاحظات">
            <Input value={notes} onChange={(e) => setNotes(e.target.value)} />
          </Field>
          <div className="flex items-end gap-2">
            <Button onClick={reset}>مسح</Button>
            <Button variant="primary" className="flex-1 whitespace-nowrap" loading={busy} onClick={save}>
              حفظ الفاتورة
            </Button>
          </div>
        </div>
        {date !== today() && <div className="mt-2 text-xs text-amber-700">تنبيه: الفاتورة ستسجل بتاريخ {date} وليس اليوم.</div>}
      </div>
    </Card>
  )
}

function SalesList({ onOpen }: { onOpen: (id: number) => void }) {
  const [page, setPage] = useState(1)
  const [from, setFrom] = useState(today())
  const [to, setTo] = useState(today())
  const [search, setSearch] = useState('')
  const [typeId, setTypeId] = useState('')
  const [kind, setKind] = useState('')
  const q = useDebounced(search)
  const types = useAsync(() => api<Lookup[]>('types.list'), [])
  const list = useAsync(
    () =>
      api<Paged<Sale> & { totals: { revenue: number; cost: number; profit: number; qty: number } }>('sales.list', {
        page,
        pageSize: 50,
        from: from || null,
        to: to || null,
        search: q || null,
        typeId: typeId ? Number(typeId) : null,
        kind: kind || null
      }),
    [page, from, to, q, typeId, kind]
  )
  const t = list.data?.totals
  return (
    <Card title="سجل المبيعات" pad={false}>
      <div className="flex flex-wrap items-center gap-2 border-b border-ink-100 p-3">
        <span className="text-sm text-ink-500">من</span>
        <Input type="date" className="w-40" value={from} onChange={(e) => (setFrom(e.target.value), setPage(1))} />
        <span className="text-sm text-ink-500">إلى</span>
        <Input type="date" className="w-40" value={to} onChange={(e) => (setTo(e.target.value), setPage(1))} />
        <Select className="w-40" value={kind} onChange={(e) => (setKind(e.target.value), setPage(1))}>
          <option value="">الكل (بيع + تفصيل)</option>
          <option value="SALE">بيع قماش مباشر</option>
          <option value="TAILORING">قماش من التفصيل</option>
        </Select>
        <Select className="w-40" value={typeId} onChange={(e) => (setTypeId(e.target.value), setPage(1))}>
          <option value="">كل الأنواع</option>
          {types.data?.map((x) => (
            <option key={x.id} value={x.id}>
              {x.name}
            </option>
          ))}
        </Select>
        <div className="relative w-64">
          <Search className="absolute right-3 top-3 size-4 text-ink-300" />
          <Input className="pr-9" placeholder="رقم الفاتورة / العميل" value={search} onChange={(e) => (setSearch(e.target.value), setPage(1))} />
        </div>
        <Button size="sm" variant="ghost" onClick={() => (setFrom(''), setTo(''))}>
          كل الفترات
        </Button>
      </div>
      {t && (
        <div className="grid grid-cols-2 gap-3 border-b border-ink-100 bg-ink-50/60 px-4 py-3 text-sm md:grid-cols-5">
          <div>عدد العمليات: <b>{list.data?.total}</b></div>
          <div>الأمتار: <b className="num">{formatMeters(t.qty)}</b></div>
          <div>الإيراد: <b className="num">{formatEGP(t.revenue)}</b></div>
          <div>التكلفة: <b className="num">{formatEGP(t.cost)}</b></div>
          <div>مجمل الربح: <b className={t.profit < 0 ? "num text-red-600" : "num text-emerald-700"}>{formatEGP(t.profit)}</b></div>
        </div>
      )}
      {list.loading && !list.data ? (
        <Loading />
      ) : !list.data?.rows.length ? (
        <Empty>لا توجد مبيعات في هذه الفترة</Empty>
      ) : (
        <>
          <table className="tbl">
            <thead>
              <tr>
                <th>الفاتورة / الطلب</th>
                <th>التاريخ</th>
                <th>الأصناف</th>
                <th>العميل</th>
                <th>الكمية</th>
                <th>الإيراد</th>
                <th>التكلفة</th>
                <th>الربح</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {list.data.rows.map((s) => (
                <tr key={`${s.source ?? 'SALE'}-${s.id}`} className="clickable" onClick={() => onOpen(s.id)}>
                  <td className="num font-semibold">
                    {s.invoice_no}{' '}
                    {s.source === 'TAILORING' && <Badge tone="blue">تفصيل</Badge>}
                  </td>
                  <td className="num text-ink-500">{s.business_date}</td>
                  <td className="max-w-[240px] truncate">{s.fabric_names}</td>
                  <td>{s.customer_name ?? '—'}</td>
                  <td><Meters v={s.total_qty} /></td>
                  <td><Money v={s.revenue} /></td>
                  <td className="text-ink-500"><Money v={s.cost} /></td>
                  <td><Money v={s.profit} colored /></td>
                  <td>{s.source === 'TAILORING' ? <Badge tone="blue">من التفصيل</Badge> : s.reversal_of_id ? <Badge tone="amber">إلغاء {s.reversal_of_no}</Badge> : s.reversed_by_id ? <Badge tone="red">ملغاة</Badge> : null}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <Pagination page={page} pageSize={50} total={list.data.total} onPage={setPage} />
        </>
      )}
    </Card>
  )
}

export function SaleDetail({ id, onClose }: { id: number; onClose: () => void }) {
  const { data: s } = useAsync(() => api<Sale>('sales.get', id), [id])
  const [reason, setReason] = useState('')
  const [date, setDate] = useState(today())
  const { confirm } = useUi()
  const { busy, run } = useAction()
  const { busy: printing, run: print } = useAction()
  /** lines ticked by the user: the totals row adds up only these (none or all ticked = every line) */
  const [picked, setPicked] = useState<Set<number>>(() => new Set())
  if (!s) return null
  const lines = s.lines ?? []
  const some = picked.size > 0 && picked.size < lines.length
  const counted = some ? lines.filter((l) => picked.has(l.id)) : lines
  const sum = (k: 'qty' | 'revenue' | 'cost' | 'profit') => counted.reduce((a, l) => a + l[k], 0)
  const allTicked = lines.length > 0 && picked.size === lines.length
  const toggle = (id: number) =>
    setPicked((p) => {
      const n = new Set(p)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  const isTailoring = s.source === 'TAILORING'
  const canReverse = !isTailoring && !s.reversal_of_id && !s.reversed_by_id
  return (
    <Modal
      open
      onClose={onClose}
      title={isTailoring ? `قماش من طلب التفصيل ${s.invoice_no}` : `فاتورة بيع ${s.invoice_no}`}
      width="max-w-3xl"
      footer={
        <>
          <Button onClick={onClose}>إغلاق</Button>
          {!isTailoring && (
            <Button variant="primary" icon={<Printer className="size-4" />} loading={printing} onClick={() => print(async () => api('sales.print', s.id))}>
              طباعة الفاتورة
            </Button>
          )}
        </>
      }
    >
      <div className="mb-3 grid grid-cols-2 gap-2 text-sm md:grid-cols-4">
        <div>التاريخ: <b className="num">{s.business_date}</b></div>
        <div>وقت التسجيل: <b className="num">{s.created_at}</b></div>
        <div>العميل: <b>{s.customer_name ?? '—'}</b></div>
        <div>الموبايل: <b className="num">{s.customer_phone ?? '—'}</b></div>
      </div>
      {isTailoring && <Notice tone="info">القماش ده جاي من طلب التفصيل {s.invoice_no} — ظاهر هنا بتكلفة المتر عشان تتابع القماش الخارج في التفصيل، لكن مش متسجل كفاتورة بيع منفصلة وحسبته تبع التفصيل.</Notice>}
      {s.reversal_of_id && <Notice tone="warn">هذه فاتورة إلغاء للفاتورة {s.reversal_of_no}. السبب: {s.reversal_reason}</Notice>}
      {s.reversed_by_id && <Notice tone="warn">تم إلغاء هذه الفاتورة بالقيد {s.reversed_by_no}. تبقى في سجل يومها الأصلي كما هي.</Notice>}
      <table className="tbl mt-3">
        <thead>
          <tr>
            <th className="w-10">
              <input
                type="checkbox"
                className="size-4 cursor-pointer accent-navy-600 align-middle"
                title="تحديد الكل"
                aria-label="تحديد الكل"
                checked={allTicked}
                ref={(el) => {
                  if (el) el.indeterminate = some
                }}
                onChange={() => setPicked(allTicked ? new Set() : new Set(lines.map((l) => l.id)))}
              />
            </th>
            <th>القماش</th>
            <th>الكمية</th>
            <th>سعر البيع/م</th>
            <th>تكلفة المتر</th>
            <th>الإيراد</th>
            <th>التكلفة</th>
            <th>الربح</th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.id} className={cx('cursor-pointer', picked.has(l.id) && 'bg-sky-50')} onClick={() => toggle(l.id)}>
              <td onClick={(e) => e.stopPropagation()}>
                <input type="checkbox" className="size-4 cursor-pointer accent-navy-600 align-middle" aria-label={`تحديد ${l.fabric_name}`} checked={picked.has(l.id)} onChange={() => toggle(l.id)} />
              </td>
              <td>
                {l.fabric_name} <span className="text-xs text-ink-400">{l.sku}</span>
              </td>
              <td><Meters v={l.qty} /></td>
              <td><Money v={l.unit_price} /></td>
              <td className="text-ink-500"><Money v={l.unit_cost} /></td>
              <td><Money v={l.revenue} /></td>
              <td><Money v={l.cost} /></td>
              <td><Money v={l.profit} colored /></td>
            </tr>
          ))}
        </tbody>
        <tfoot>
          <tr className={cx(some && 'bg-sky-50')}>
            <td colSpan={2}>
              {some ? `إجمالي المحدد (${counted.length} من ${lines.length})` : 'الإجمالي (كل السطور)'}
            </td>
            <td><Meters v={sum('qty')} /></td>
            <td colSpan={2}></td>
            <td><Money v={sum('revenue')} /></td>
            <td><Money v={sum('cost')} /></td>
            <td><Money v={sum('profit')} colored /></td>
          </tr>
        </tfoot>
      </table>
      {s.notes && <p className="mt-2 text-sm text-ink-500">ملاحظات: {s.notes}</p>}
      {canReverse && (
        <div className="mt-4 rounded-lg border border-ink-200 p-3">
          <div className="mb-2 font-semibold">إلغاء الفاتورة (مرتجع)</div>
          <div className="flex items-end gap-2">
            <Field label="تاريخ الإلغاء">
              <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
            </Field>
            <Field label="السبب *" className="flex-1">
              <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="مرتجع من العميل / خطأ في الإدخال" />
            </Field>
            <Button
              variant="danger"
              loading={busy}
              icon={<Undo2 className="size-4" />}
              onClick={async () => {
                if (
                  await confirm({
                    title: 'إلغاء فاتورة البيع',
                    body: `سيتم تسجيل قيد إلغاء بتاريخ ${date} يعكس الإيراد والربح، وإرجاع ${formatMeters(s.total_qty)} للمخزون بتكلفتها الأصلية. تقرير يوم ${s.business_date} لن يتغير.`,
                    confirmText: 'تأكيد الإلغاء',
                    danger: true
                  })
                )
                  run(async () => {
                    await api('sales.reverse', { id: s.id, date, reason })
                    notifyChanged()
                    onClose()
                  }, 'تم إلغاء الفاتورة')
              }}
            >
              إلغاء الفاتورة
            </Button>
          </div>
        </div>
      )}
    </Modal>
  )
}
