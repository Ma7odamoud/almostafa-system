import { useEffect, useMemo, useState } from 'react'
import { Ban, Check, CheckCircle2, Coins, Pencil, PlayCircle, Plus, Scale, Search, Smartphone, Trash2, Truck, X } from 'lucide-react'
import type { Customer, Fabric, Lookup, Paged, TailoringOrder } from '@shared/types'
import { ITEM_TYPES, measurementsText, parseMeasurements } from '@shared/measurements'
import { formatEGP, formatMeters, parseEGP, parseMeters, toInputEGP, toInputMeters, wacIssueCost } from '@shared/money'
import { formatDateAr, today } from '@shared/dates'
import { api, notifyChanged, useAsync, useDebounced } from '../lib/api'
import { ENTRY_LABEL, PAYMENT_LABEL, STATUS_LABEL, STATUS_TONE } from '../lib/labels'
import { Badge, Button, Card, Empty, Field, Input, Loading, Meters, Modal, Money, NumInput, PageHeader, Pagination, Select, Tabs, Textarea, cx, useAction, useUi } from '../components/ui'
import { FabricPicker } from '../components/FabricPicker'

type StatusFilter = 'OPEN' | 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'DELIVERED' | 'CANCELLED' | ''

export function Tailoring() {
  const [status, setStatus] = useState<StatusFilter>('OPEN')
  const [page, setPage] = useState(1)
  const [search, setSearch] = useState('')
  const [form, setForm] = useState<TailoringOrder | 'new' | null>(null)
  const [open, setOpen] = useState<number | null>(null)
  const q = useDebounced(search)
  const list = useAsync(() => api<Paged<TailoringOrder>>('tailoring.list', { page, pageSize: 50, status: status || null, search: q || null }), [page, status, q])
  const { confirm } = useUi()
  const { busy, run } = useAction()
  const [doing, setDoing] = useState<number | null>(null)

  /** "Done": completed and fully paid in one step (remaining 0, status changes, profit recorded). */
  const completeAndPay = async (o: TailoringOrder) => {
    const steps: string[] = []
    if (o.status === 'PENDING' || o.status === 'IN_PROGRESS') steps.push(`هيتسجل الطلب «مكتمل» ويتحسب ربحه (${formatEGP(o.profit)}).`)
    if (o.remaining > 0) steps.push(`هيتسجل سداد الباقي ${formatEGP(o.remaining)} بتاريخ النهارده، والمتبقي يبقى صفر.`)
    const ok = await confirm({
      title: `إكمال وسداد الطلب ${o.order_no}`,
      body: (
        <div>
          {o.customer_name && <div className="mb-2 font-semibold">{o.customer_name}</div>}
          <ul className="list-disc pr-5">{steps.map((x) => <li key={x}>{x}</li>)}</ul>
        </div>
      ),
      confirmText: 'تمام، اكتمل واتدفع'
    })
    if (!ok) return
    setDoing(o.id)
    await run(async () => {
      await api('tailoring.complete', { id: o.id, date: today() })
      notifyChanged()
    }, `الطلب ${o.order_no} اكتمل واتدفع بالكامل`)
    setDoing(null)
  }

  return (
    <>
      <PageHeader
        title="طلبات التفصيل"
        subtitle="حجز القماش عند الطلب ← خصمه من المخزن عند بدء التنفيذ ← احتساب الربح عند الاكتمال"
        actions={
          <Button variant="brand" icon={<Plus className="size-4" />} onClick={() => setForm('new')}>
            طلب تفصيل جديد
          </Button>
        }
      />
      <Card pad={false}>
        <div className="flex flex-wrap items-center gap-2 border-b border-ink-100 p-3">
          <Tabs
            value={status}
            onChange={(v) => (setStatus(v), setPage(1))}
            items={[
              { value: 'OPEN', label: 'المفتوحة' },
              { value: 'PENDING', label: STATUS_LABEL.PENDING },
              { value: 'IN_PROGRESS', label: STATUS_LABEL.IN_PROGRESS },
              { value: 'COMPLETED', label: STATUS_LABEL.COMPLETED },
              { value: 'DELIVERED', label: STATUS_LABEL.DELIVERED },
              { value: 'CANCELLED', label: STATUS_LABEL.CANCELLED },
              { value: '', label: 'الكل' }
            ]}
          />
          <div className="relative w-64">
            <Search className="absolute right-3 top-3 size-4 text-ink-300" />
            <Input className="pr-9" placeholder="رقم الطلب / العميل / الموبايل" value={search} onChange={(e) => (setSearch(e.target.value), setPage(1))} />
          </div>
        </div>
        {list.loading && !list.data ? (
          <Loading />
        ) : !list.data?.rows.length ? (
          <Empty>لا توجد طلبات</Empty>
        ) : (
          <>
            <table className="tbl">
              <thead>
                <tr>
                  <th>الطلب</th>
                  <th>العميل</th>
                  <th>القماش</th>
                  <th>تاريخ الطلب</th>
                  <th>التسليم</th>
                  <th>سعر البدلة</th>
                  <th>المدفوع</th>
                  <th>المتبقي</th>
                  <th>الحالة</th>
                  <th className="w-24">إجراء</th>
                </tr>
              </thead>
              <tbody>
                {list.data.rows.map((o) => {
                  const canFinish = ['PENDING', 'IN_PROGRESS'].includes(o.status) || (['COMPLETED', 'DELIVERED'].includes(o.status) && o.remaining > 0)
                  const late = o.due_date && o.due_date < today() && ['PENDING', 'IN_PROGRESS', 'COMPLETED'].includes(o.status)
                  return (
                    <tr key={o.id} className="clickable" onClick={() => setOpen(o.id)}>
                      <td className="num font-semibold">
                        {o.order_no}
                        {!!o.from_app && <Smartphone className="mr-1 inline size-3.5 text-ink-300" aria-label="من برنامج العملاء" />}
                        {(o.item_count ?? 0) > 1 && <div className="text-[11px] font-normal text-ink-400">{o.item_types}</div>}
                      </td>
                      <td>
                        {o.customer_name ?? '—'}
                        {o.customer_phone && <div className="num text-xs text-ink-400">{o.customer_phone}</div>}
                      </td>
                      <td className="max-w-[200px] truncate">{o.fabric_source === 'CUSTOMER' ? <Badge>قماش العميل</Badge> : o.fabric_names}</td>
                      <td className="num text-ink-500">{o.order_date}</td>
                      <td className={cx('num', late ? 'font-bold text-red-600' : 'text-ink-500')}>{o.due_date ?? '—'}</td>
                      <td><Money v={o.suit_price} /></td>
                      <td>{o.paid > 0 ? <Money v={o.paid} className="text-emerald-700" /> : <span className="text-ink-300">—</span>}</td>
                      <td>{o.remaining > 0 ? <Money v={o.remaining} className="font-semibold text-amber-700" /> : <span className="text-ink-300">—</span>}</td>
                      <td><Badge tone={STATUS_TONE[o.status]}>{STATUS_LABEL[o.status]}</Badge></td>
                      <td onClick={(e) => e.stopPropagation()}>
                        {canFinish && (
                          <Button
                            size="sm"
                            variant="primary"
                            title="إكمال الطلب وسداد الباقي مرة واحدة"
                            icon={<Check className="size-4" />}
                            loading={busy && doing === o.id}
                            disabled={busy && doing !== o.id}
                            onClick={() => completeAndPay(o)}
                          >
                            تم
                          </Button>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
            <Pagination page={page} pageSize={50} total={list.data.total} onPage={setPage} />
          </>
        )}
      </Card>
      {form &&
        (form === 'new' || (form.status === 'PENDING' && (form.items?.length ?? 0) > 0) ? (
          <ItemsOrderForm order={form === 'new' ? undefined : form} onClose={() => setForm(null)} onSaved={(id) => setOpen(id)} />
        ) : (
          <OrderForm order={form} onClose={() => setForm(null)} onSaved={(id) => setOpen(id)} />
        ))}
      {open && <OrderDetail id={open} onClose={() => setOpen(null)} onEdit={(o) => setForm(o)} />}
    </>
  )
}

// ---------------------------------------------------------------- form
type FLine = { key: number; fabricId: number | null; qty: string }

function OrderForm({ order, onClose, onSaved }: { order?: TailoringOrder; onClose: () => void; onSaved: (id: number) => void }) {
  const fabrics = useAsync(() => api<Fabric[]>('fabrics.list', {}), [])
  const editingLines = !order || order.status === 'PENDING'
  const [v, setV] = useState({
    customerName: order?.customer_name ?? '',
    customerPhone: order?.customer_phone ?? '',
    description: order?.description ?? 'بدلة رجالي',
    fabricSource: order?.fabric_source ?? 'STORE',
    suitPrice: toInputEGP(order?.suit_price),
    tailorFee: toInputEGP(order?.tailor_fee),
    extraCosts: toInputEGP(order?.extra_costs) || '',
    orderDate: order?.order_date ?? today(),
    dueDate: order?.due_date ?? '',
    measurements: order?.measurements ?? '',
    notes: order?.notes ?? '',
    deposit: ''
  })
  const [lines, setLines] = useState<FLine[]>(() => {
    const existing = order?.lines?.filter((l) => l.state === 'RESERVED' || l.state === 'CONSUMED') ?? []
    return existing.length ? existing.map((l) => ({ key: l.id, fabricId: l.fabric_id, qty: toInputMeters(l.qty) })) : [{ key: 1, fabricId: null, qty: '' }]
  })
  const byId = useMemo(() => new Map((fabrics.data ?? []).map((f) => [f.id, f])), [fabrics.data])
  const resolved = useMemo(() => lines.map((l) => ({ ...l, fabric: (l.fabricId && byId.get(l.fabricId)) || null })), [lines, byId])
  const updLine = (key: number, patch: Partial<FLine>) => setLines((ls) => ls.map((x) => (x.key === key ? { ...x, ...patch } : x)))
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => setV({ ...v, [k]: e.target.value })
  const { busy, run } = useAction()

  const calc = useMemo(() => {
    const safe = (fn: () => number) => {
      try {
        return fn()
      } catch {
        return 0
      }
    }
    const price = safe(() => parseEGP(v.suitPrice))
    const fee = safe(() => parseEGP(v.tailorFee))
    const extra = safe(() => (v.extraCosts ? parseEGP(v.extraCosts) : 0))
    const fabricCost = !editingLines
      ? (order?.fabric_cost ?? 0)
      : resolved.reduce((a, l) => {
            if (!l.fabric) return a
            const qty = safe(() => parseMeters(l.qty))
            if (!qty || qty > l.fabric.stock_qty || l.fabric.stock_qty === 0) return a
            return a + wacIssueCost(l.fabric.stock_qty, l.fabric.stock_value, qty)
          }, 0)
    return { price, fee, extra, fabricCost, profit: price - fabricCost - fee - extra }
  }, [v, resolved, editingLines, order])

  const save = () =>
    run(async () => {
      const o = await api<TailoringOrder>('tailoring.save', {
        id: order?.id ?? null,
        customerName: v.customerName || null,
        customerPhone: v.customerPhone || null,
        description: v.description || null,
        fabricSource: v.fabricSource,
        lines: lines
          .filter((l) => l.fabricId || l.qty)
          .map((l, i) => {
            if (!l.fabricId) throw new Error(`اختر القماش في السطر ${i + 1}`)
            return { fabricId: l.fabricId, qty: parseMeters(l.qty, `كمية القماش (سطر ${i + 1})`) }
          }),
        suitPrice: parseEGP(v.suitPrice, 'سعر البدلة'),
        tailorFee: v.tailorFee ? parseEGP(v.tailorFee, 'حق الترزي') : 0,
        extraCosts: v.extraCosts ? parseEGP(v.extraCosts, 'التكاليف الإضافية') : 0,
        orderDate: v.orderDate,
        dueDate: v.dueDate || null,
        measurements: v.measurements || null,
        notes: v.notes || null,
        deposit: !order && v.deposit ? parseEGP(v.deposit, 'العربون') : 0
      })
      notifyChanged()
      onClose()
      onSaved(o.id)
    }, order ? 'تم حفظ التعديلات' : 'تم تسجيل الطلب وحجز القماش')

  return (
    <Modal
      open
      onClose={onClose}
      title={order ? `تعديل الطلب ${order.order_no}` : 'طلب تفصيل جديد'}
      width="max-w-4xl"
      footer={
        <>
          <Button onClick={onClose}>إلغاء</Button>
          <Button variant="brand" loading={busy} onClick={save}>
            حفظ الطلب
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-3 gap-4">
        <Field label="اسم العميل">
          <Input value={v.customerName} onChange={set('customerName')} autoFocus />
        </Field>
        <Field label="الموبايل">
          <Input dir="ltr" value={v.customerPhone} onChange={set('customerPhone')} />
        </Field>
        <Field label="وصف الطلب">
          <Input value={v.description} onChange={set('description')} />
        </Field>
        <Field label="تاريخ الطلب">
          <Input type="date" value={v.orderDate} onChange={set('orderDate')} />
        </Field>
        <Field label="تاريخ التسليم المتوقع">
          <Input type="date" value={v.dueDate} onChange={set('dueDate')} />
        </Field>
        <Field label="مصدر القماش">
          <Select value={v.fabricSource} onChange={set('fabricSource')} disabled={!editingLines}>
            <option value="STORE">من مخزن المحل</option>
            <option value="CUSTOMER">قماش العميل</option>
          </Select>
        </Field>
      </div>

      <div className="mt-4 rounded-lg border border-ink-200 p-3">
        <div className="mb-2 flex items-center justify-between">
          <span className="font-semibold">القماش المستخدم {v.fabricSource === 'CUSTOMER' && <span className="text-xs text-ink-400">(اختياري — مثل البطانة من المحل)</span>}</span>
          {!editingLines && <span className="text-xs text-amber-700">تم قص القماش — لا يمكن تعديل الكميات</span>}
        </div>
        {resolved.map((l) => (
          <div key={l.key} className="mb-2 grid grid-cols-[1fr_160px_40px] items-start gap-2">
            {editingLines ? (
              <FabricPicker fabrics={fabrics.data ?? []} value={l.fabricId} onChange={(f) => updLine(l.key, { fabricId: f?.id ?? null })} />
            ) : (
              <Input disabled value={order?.lines?.find((x) => x.fabric_id === l.fabricId)?.fabric_name ?? ''} />
            )}
            <NumInput suffix="متر" disabled={!editingLines} value={l.qty} onChange={(e) => updLine(l.key, { qty: e.target.value })} />
            {editingLines && lines.length > 1 ? (
              <Button size="sm" variant="ghost" icon={<Trash2 className="size-4" />} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))} />
            ) : (
              <span />
            )}
          </div>
        ))}
        {editingLines && (
          <Button size="sm" variant="ghost" icon={<Plus className="size-4" />} onClick={() => setLines((ls) => [...ls, { key: Date.now(), fabricId: null, qty: '' }])}>
            إضافة قماش (بطانة...)
          </Button>
        )}
      </div>

      <div className="mt-4 grid grid-cols-4 gap-4">
        <Field label="سعر البدلة للعميل *">
          <NumInput suffix="ج.م" value={v.suitPrice} onChange={set('suitPrice')} />
        </Field>
        <Field label="حق الترزي" hint="اتركه صفراً لو الترزي بمرتب شهري">
          <NumInput suffix="ج.م" value={v.tailorFee} onChange={set('tailorFee')} />
        </Field>
        <Field label="تكاليف إضافية" hint="زراير، بطانة مشتراة، ...">
          <NumInput suffix="ج.م" value={v.extraCosts} onChange={set('extraCosts')} />
        </Field>
        {!order ? (
          <Field label="عربون مدفوع">
            <NumInput suffix="ج.م" value={v.deposit} onChange={set('deposit')} />
          </Field>
        ) : (
          <div />
        )}
      </div>

      <div className="mt-4 grid grid-cols-4 gap-3 rounded-lg bg-ink-50 p-3 text-sm">
        <div>
          تكلفة القماش {v.fabricSource === 'STORE' && <span className="text-xs text-ink-400">(تقديرية بمتوسط التكلفة الحالي)</span>}
          <div className="num mt-1 text-right font-bold">{formatEGP(calc.fabricCost)}</div>
        </div>
        <div>
          تكلفة التفصيل
          <div className="num mt-1 text-right font-bold">{formatEGP(calc.fee + calc.extra)}</div>
        </div>
        <div>
          سعر البدلة
          <div className="num mt-1 text-right font-bold">{formatEGP(calc.price)}</div>
        </div>
        <div>
          صافي الربح المتوقع
          <div className={cx('num mt-1 text-right text-lg font-bold', calc.profit >= 0 ? 'text-emerald-700' : 'text-red-600')}>{formatEGP(calc.profit)}</div>
        </div>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-4">
        <Field label="المقاسات">
          <Textarea value={v.measurements} onChange={set('measurements')} placeholder="الطول، الكتف، الصدر، الوسط، الكم..." />
        </Field>
        <Field label="ملاحظات">
          <Textarea value={v.notes} onChange={set('notes')} />
        </Field>
      </div>
    </Modal>
  )
}

// ---------------------------------------------------------------- form with items (one visit, several pieces)
type FItem = {
  key: number
  itemType: string
  other: string
  fabricSource: 'STORE' | 'CUSTOMER'
  fabricId: number | null
  fabricName: string
  qty: string
  price: string
  tailorFee: string
  notes: string
}

const OTHER = '__other__'
const emptyItem = (key: number): FItem => ({ key, itemType: 'بدلة', other: '', fabricSource: 'STORE', fabricId: null, fabricName: '', qty: '', price: '', tailorFee: '', notes: '' })

function CustomerPicker({ value, onPick, onClear }: { value: Lookup | null; onPick: (c: Lookup) => void; onClear: () => void }) {
  const [q, setQ] = useState('')
  const dq = useDebounced(q)
  const found = useAsync(() => (dq.trim() ? api<Lookup[]>('customers.list', dq.trim()) : Promise.resolve([] as Lookup[])), [dq])
  if (value)
    return (
      <div className="flex h-10 items-center justify-between rounded-lg border border-emerald-200 bg-emerald-50 px-3 text-sm">
        <span>
          <b>{value.name}</b> {value.phone && <span className="num text-ink-500">{value.phone}</span>}
        </span>
        <button className="cursor-pointer text-ink-400 hover:text-ink-700" onClick={onClear} aria-label="اختيار عميل تاني">
          <X className="size-4" />
        </button>
      </div>
    )
  return (
    <div className="relative">
      <Search className="absolute right-3 top-3 size-4 text-ink-300" />
      <Input className="pr-9" placeholder="دور على عميل مسجل بالاسم أو الموبايل" value={q} onChange={(e) => setQ(e.target.value)} />
      {!!found.data?.length && (
        <div className="absolute z-10 mt-1 max-h-60 w-full overflow-y-auto rounded-lg border border-ink-200 bg-white shadow-lg">
          {found.data.map((c) => (
            <button key={c.id} className="flex w-full cursor-pointer justify-between px-3 py-2 text-right text-sm hover:bg-ink-50" onClick={() => (onPick(c), setQ(''))}>
              <span>{c.name}</span>
              <span className="num text-ink-400">{c.phone}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export function ItemsOrderForm({ order, customer, onClose, onSaved }: { order?: TailoringOrder; customer?: Lookup; onClose: () => void; onSaved: (id: number) => void }) {
  const fabrics = useAsync(() => api<Fabric[]>('fabrics.list', {}), [])
  const [picked, setPicked] = useState<Lookup | null>(order?.customer_id ? { id: order.customer_id, name: order.customer_name ?? '', phone: order.customer_phone } : (customer ?? null))
  const [v, setV] = useState({
    customerName: '',
    customerPhone: '',
    orderDate: order?.order_date ?? today(),
    dueDate: order?.due_date ?? '',
    extraCosts: toInputEGP(order?.extra_costs) || '',
    measurements: order?.measurements ?? '',
    notes: order?.notes ?? '',
    deposit: ''
  })
  const [items, setItems] = useState<FItem[]>(() =>
    order?.items?.length
      ? order.items.map((i) => {
          const known = (ITEM_TYPES as readonly string[]).includes(i.item_type)
          return {
            key: i.id,
            itemType: known ? i.item_type : OTHER,
            other: known ? '' : i.item_type,
            fabricSource: i.fabric_source,
            fabricId: i.fabric_id,
            fabricName: i.fabric_source === 'CUSTOMER' ? (i.fabric_name ?? '') : '',
            qty: i.qty ? toInputMeters(i.qty) : '',
            price: toInputEGP(i.price),
            tailorFee: i.tailor_fee ? toInputEGP(i.tailor_fee) : '',
            notes: i.notes ?? ''
          }
        })
      : [emptyItem(1)]
  )
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => setV({ ...v, [k]: e.target.value })
  const upd = (key: number, patch: Partial<FItem>) => setItems((xs) => xs.map((x) => (x.key === key ? { ...x, ...patch } : x)))
  const byId = useMemo(() => new Map((fabrics.data ?? []).map((f) => [f.id, f])), [fabrics.data])
  const { busy, run } = useAction()

  // the customer's saved measurements fill the order's measurements (still editable)
  useEffect(() => {
    if (!picked || order) return
    api<Customer>('customers.get', picked.id)
      .then((c) => {
        const text = measurementsText(parseMeasurements(c.measurements), c.jacket_notes, c.trouser_notes)
        if (text) setV((x) => ({ ...x, measurements: text }))
      })
      .catch(() => undefined)
  }, [picked, order])

  const calc = useMemo(() => {
    const safe = (fn: () => number) => {
      try {
        return fn()
      } catch {
        return 0
      }
    }
    let price = 0
    let fee = 0
    let fabricCost = 0
    for (const i of items) {
      price += safe(() => (i.price ? parseEGP(i.price) : 0))
      fee += safe(() => (i.tailorFee ? parseEGP(i.tailorFee) : 0))
      const f = i.fabricSource === 'STORE' && i.fabricId ? byId.get(i.fabricId) : null
      const qty = safe(() => (i.qty ? parseMeters(i.qty) : 0))
      if (f && qty && qty <= f.stock_qty && f.stock_qty > 0) fabricCost += wacIssueCost(f.stock_qty, f.stock_value, qty)
    }
    const extra = safe(() => (v.extraCosts ? parseEGP(v.extraCosts) : 0))
    const deposit = safe(() => (v.deposit ? parseEGP(v.deposit) : 0))
    return { price, fee, extra, fabricCost, deposit, profit: price - fabricCost - fee - extra }
  }, [items, v, byId])

  const save = () =>
    run(async () => {
      if (!picked && !v.customerName.trim() && !v.customerPhone.trim()) throw new Error('اختار العميل أو اكتب اسمه')
      const payloadItems = items.map((i, n) => {
        const label = `القطعة ${n + 1}`
        const itemType = (i.itemType === OTHER ? i.other : i.itemType).trim()
        if (!itemType) throw new Error(`${label}: اكتب نوع القطعة`)
        if (i.fabricSource === 'STORE' && !i.fabricId) throw new Error(`${label}: اختار القماش من المخزن`)
        const qty = i.qty ? parseMeters(i.qty, `${label}: عدد الأمتار`) : null
        if (i.fabricSource === 'STORE' && !qty) throw new Error(`${label}: اكتب عدد الأمتار`)
        return {
          itemType,
          fabricSource: i.fabricSource,
          fabricId: i.fabricSource === 'STORE' ? i.fabricId : null,
          fabricName: i.fabricSource === 'CUSTOMER' ? i.fabricName.trim() || null : null,
          qty,
          price: parseEGP(i.price, `${label}: السعر`),
          tailorFee: i.tailorFee ? parseEGP(i.tailorFee, `${label}: تكلفة الترزي`) : 0,
          notes: i.notes.trim() || null
        }
      })
      if (!payloadItems.some((i) => i.price > 0)) throw new Error('اكتب سعر قطعة واحدة على الأقل')
      const o = await api<TailoringOrder>('tailoring.save', {
        id: order?.id ?? null,
        customerId: picked?.id ?? null,
        customerName: picked ? picked.name : v.customerName.trim() || null,
        customerPhone: picked ? (picked.phone ?? null) : v.customerPhone.trim() || null,
        items: payloadItems,
        extraCosts: v.extraCosts ? parseEGP(v.extraCosts, 'التكاليف الإضافية') : 0,
        orderDate: v.orderDate,
        dueDate: v.dueDate || null,
        measurements: v.measurements || null,
        notes: v.notes || null,
        deposit: !order && v.deposit ? parseEGP(v.deposit, 'العربون') : 0
      })
      notifyChanged()
      onClose()
      onSaved(o.id)
    }, order ? 'تم حفظ التعديلات' : 'تم تسجيل الطلب وحجز القماش')

  return (
    <Modal
      open
      onClose={onClose}
      title={order ? `تعديل الطلب ${order.order_no}` : 'طلب تفصيل جديد'}
      width="max-w-5xl"
      footer={
        <>
          <Button onClick={onClose}>إلغاء</Button>
          <Button variant="brand" loading={busy} onClick={save}>
            حفظ الطلب
          </Button>
        </>
      }
    >
      <h4 className="mb-2 font-bold">١. العميل</h4>
      <div className="mb-4 grid grid-cols-3 gap-4">
        <Field label="عميل مسجل" className="col-span-3 md:col-span-1">
          <CustomerPicker value={picked} onPick={setPicked} onClear={() => setPicked(null)} />
        </Field>
        {!picked && (
          <>
            <Field label="أو اسم عميل جديد">
              <Input value={v.customerName} onChange={set('customerName')} />
            </Field>
            <Field label="الموبايل">
              <Input dir="ltr" value={v.customerPhone} onChange={set('customerPhone')} />
            </Field>
          </>
        )}
      </div>

      <h4 className="mb-2 font-bold">٢. القطع المطلوبة</h4>
      <div className="mb-2 space-y-3">
        {items.map((i, n) => {
          const f = i.fabricId ? byId.get(i.fabricId) : null
          return (
            <div key={i.key} className="rounded-lg border border-ink-200 border-r-4 border-r-brand-500 p-3">
              <div className="mb-2 flex items-center justify-between">
                <b>القطعة {n + 1}</b>
                {items.length > 1 && (
                  <Button size="sm" variant="danger" icon={<Trash2 className="size-4" />} onClick={() => setItems((xs) => xs.filter((x) => x.key !== i.key))}>
                    حذف القطعة
                  </Button>
                )}
              </div>
              <div className="grid grid-cols-4 gap-3">
                <Field label="نوع القطعة *">
                  <Select value={i.itemType} onChange={(e) => upd(i.key, { itemType: e.target.value })}>
                    {ITEM_TYPES.map((t) => (
                      <option key={t} value={t}>{t}</option>
                    ))}
                    <option value={OTHER}>أخرى (اكتبها)</option>
                  </Select>
                  {i.itemType === OTHER && <Input className="mt-1" placeholder="اكتب نوع القطعة" value={i.other} onChange={(e) => upd(i.key, { other: e.target.value })} />}
                </Field>
                <Field label="القماش منين؟">
                  <Select value={i.fabricSource} onChange={(e) => upd(i.key, { fabricSource: e.target.value as FItem['fabricSource'] })}>
                    <option value="STORE">من مخزن المحل</option>
                    <option value="CUSTOMER">قماش العميل</option>
                  </Select>
                </Field>
                {i.fabricSource === 'STORE' ? (
                  <Field label="القماش *" className="col-span-2" hint={f ? `المتاح: ${formatMeters(f.available_qty)}` : undefined}>
                    <FabricPicker fabrics={fabrics.data ?? []} value={i.fabricId} onChange={(x) => upd(i.key, { fabricId: x?.id ?? null })} />
                  </Field>
                ) : (
                  <Field label="نوع قماش العميل" className="col-span-2">
                    <Input placeholder="مثلاً: صوف كحلي" value={i.fabricName} onChange={(e) => upd(i.key, { fabricName: e.target.value })} />
                  </Field>
                )}
                <Field label={i.fabricSource === 'STORE' ? 'عدد الأمتار *' : 'عدد الأمتار'}>
                  <NumInput suffix="متر" value={i.qty} onChange={(e) => upd(i.key, { qty: e.target.value })} />
                </Field>
                <Field label="سعر القطعة للعميل *">
                  <NumInput suffix="ج.م" value={i.price} onChange={(e) => upd(i.key, { price: e.target.value })} />
                </Field>
                <Field label="تكلفة الترزي">
                  <NumInput suffix="ج.م" value={i.tailorFee} onChange={(e) => upd(i.key, { tailorFee: e.target.value })} />
                </Field>
                <Field label="ملاحظات القطعة">
                  <Input value={i.notes} onChange={(e) => upd(i.key, { notes: e.target.value })} />
                </Field>
              </div>
            </div>
          )
        })}
      </div>
      <Button variant="brand" className="mb-4 w-full" icon={<Plus className="size-4" />} onClick={() => setItems((xs) => [...xs, emptyItem(Date.now())])}>
        إضافة قطعة أخرى
      </Button>

      <h4 className="mb-2 font-bold">٣. التواريخ والدفع</h4>
      <div className="grid grid-cols-4 gap-4">
        <Field label="تاريخ الطلب">
          <Input type="date" value={v.orderDate} onChange={set('orderDate')} />
        </Field>
        <Field label="تاريخ التسليم المتوقع" hint={!order ? 'لو اتساب فاضي بيتسجل تلقائياً بعد 3 أيام' : undefined}>
          <Input type="date" value={v.dueDate} onChange={set('dueDate')} />
        </Field>
        <Field label="تكاليف إضافية" hint="زراير، بطانة مشتراة، ...">
          <NumInput suffix="ج.م" value={v.extraCosts} onChange={set('extraCosts')} />
        </Field>
        {!order ? (
          <Field label="عربون مدفوع">
            <NumInput suffix="ج.م" value={v.deposit} onChange={set('deposit')} />
          </Field>
        ) : (
          <div />
        )}
      </div>

      <div className="mt-4 grid grid-cols-5 gap-3 rounded-lg bg-ink-50 p-3 text-sm">
        <div>
          إجمالي الطلب
          <div className="num mt-1 text-right font-bold">{formatEGP(calc.price)}</div>
        </div>
        <div>
          تكلفة القماش <span className="text-xs text-ink-400">(تقديرية)</span>
          <div className="num mt-1 text-right font-bold">{formatEGP(calc.fabricCost)}</div>
        </div>
        <div>
          تكلفة الترزي والإضافات
          <div className="num mt-1 text-right font-bold">{formatEGP(calc.fee + calc.extra)}</div>
        </div>
        <div>
          الباقي على العميل
          <div className="num mt-1 text-right font-bold">{formatEGP(calc.price - calc.deposit)}</div>
        </div>
        <div>
          صافي الربح المتوقع
          <div className={cx('num mt-1 text-right text-lg font-bold', calc.profit >= 0 ? 'text-emerald-700' : 'text-red-600')}>{formatEGP(calc.profit)}</div>
        </div>
      </div>

      <div className="mt-4 grid grid-cols-2 gap-4">
        <Field label="المقاسات" hint={picked ? 'اتملت من مقاسات العميل المحفوظة' : undefined}>
          <Textarea value={v.measurements} onChange={set('measurements')} placeholder="الطول، الكتف، الصدر، الوسط، الكم..." />
        </Field>
        <Field label="ملاحظات">
          <Textarea value={v.notes} onChange={set('notes')} />
        </Field>
      </div>
    </Modal>
  )
}

// ---------------------------------------------------------------- detail
function OrderDetail({ id, onClose, onEdit, closeOnEdit = true }: { id: number; onClose: () => void; onEdit: (o: TailoringOrder) => void; closeOnEdit?: boolean }) {
  const { data: o, reload } = useAsync(() => api<TailoringOrder>('tailoring.get', id), [id])
  const [panel, setPanel] = useState<'payment' | 'adjust' | 'cancel' | null>(null)
  const [date, setDate] = useState(today())
  const { confirm } = useUi()
  const { busy, run } = useAction()
  if (!o) return null
  const openOrder = o.status === 'PENDING' || o.status === 'IN_PROGRESS'
  const recognized = o.status === 'COMPLETED' || o.status === 'DELIVERED'

  const move = async (status: 'IN_PROGRESS' | 'COMPLETED' | 'DELIVERED') => {
    const msgs = {
      IN_PROGRESS: `سيتم خصم القماش المحجوز (${formatMeters(o.fabric_qty)}) من المخزن بتكلفته الحالية وتسجيله كاستهلاك داخلي للطلب.`,
      COMPLETED: `سيتم احتساب إيراد البدلة ${formatEGP(o.suit_price)} وصافي ربحها بتاريخ ${date}. لا يمكن تعديل البيانات المالية بعد ذلك إلا بقيد تسوية.`,
      DELIVERED: o.status === 'COMPLETED' ? 'تسجيل تسليم البدلة للعميل.' : `سيتم اكتمال الطلب واحتساب ربحه وتسليمه بتاريخ ${date}.`
    }
    if (await confirm({ title: STATUS_LABEL[status], body: msgs[status], confirmText: 'تأكيد' }))
      run(async () => {
        await api('tailoring.status', { id, status, date })
        notifyChanged()
        reload()
      }, 'تم تحديث حالة الطلب')
  }

  return (
    <Modal
      open
      onClose={onClose}
      width="max-w-5xl"
      title={
        <span className="flex items-center gap-3">
          طلب {o.order_no} <Badge tone={STATUS_TONE[o.status]}>{STATUS_LABEL[o.status]}</Badge>
        </span>
      }
    >
      <div className="mb-4 grid grid-cols-2 gap-x-6 gap-y-1 text-sm md:grid-cols-4">
        <div>العميل: <b>{o.customer_name ?? '—'}</b></div>
        <div>الموبايل: <b className="num">{o.customer_phone ?? '—'}</b></div>
        <div>الطلب: <b>{formatDateAr(o.order_date)}</b></div>
        <div>التسليم المتوقع: <b>{formatDateAr(o.due_date)}</b></div>
        {o.started_date && <div>بدء التنفيذ: <b>{formatDateAr(o.started_date)}</b></div>}
        {o.completed_date && <div>الاكتمال: <b>{formatDateAr(o.completed_date)}</b></div>}
        {o.delivered_date && <div>التسليم: <b>{formatDateAr(o.delivered_date)}</b></div>}
        {o.cancelled_date && <div>الإلغاء: <b>{formatDateAr(o.cancelled_date)}</b> — {o.cancel_reason}</div>}
      </div>

      <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4 xl:grid-cols-7">
        <Box label={o.items?.length ? 'سعر الطلب' : 'سعر البدلة'} v={o.suit_price} />
        <Box label={`تكلفة القماش${o.fabric_cost_is_estimate ? ' (تقديرية)' : ''}`} v={o.fabric_cost} />
        <Box label="حق الترزي" v={o.tailor_fee} />
        <Box label="تكاليف إضافية" v={o.extra_costs} />
        <Box label={o.profit_is_projected ? 'الربح المتوقع' : 'صافي الربح'} v={o.profit} tone={o.profit >= 0 ? 'good' : 'bad'} />
        <Box label="المدفوع" v={o.paid} />
        <Box label={o.remaining < 0 ? "مستحق للعميل" : "المتبقي على العميل"} v={Math.abs(o.remaining)} tone={o.remaining > 0 ? "bad" : undefined} />
      </div>

      {o.status !== 'CANCELLED' && o.status !== 'DELIVERED' && (
        <div className="mb-4 flex flex-wrap items-end gap-2 rounded-lg border border-ink-200 bg-ink-50/50 p-3">
          <Field label="تاريخ الإجراء">
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} className="w-44" />
          </Field>
          {o.status === 'PENDING' && (
            <Button icon={<PlayCircle className="size-4" />} loading={busy} onClick={() => move('IN_PROGRESS')}>
              بدء التنفيذ (قص القماش)
            </Button>
          )}
          {openOrder && (
            <Button variant="primary" icon={<CheckCircle2 className="size-4" />} loading={busy} onClick={() => move('COMPLETED')}>
              اكتمال البدلة
            </Button>
          )}
          <Button variant={o.status === 'COMPLETED' ? 'primary' : 'secondary'} icon={<Truck className="size-4" />} loading={busy} onClick={() => move('DELIVERED')}>
            تسليم للعميل
          </Button>
          <Button icon={<Coins className="size-4" />} onClick={() => setPanel(panel === 'payment' ? null : 'payment')}>
            دفعة
          </Button>
          {openOrder && (
            <Button
              icon={<Pencil className="size-4" />}
              onClick={() => {
                if (closeOnEdit) onClose()
                onEdit(o)
              }}
            >
              تعديل
            </Button>
          )}
          {recognized && (
            <Button icon={<Scale className="size-4" />} onClick={() => setPanel(panel === 'adjust' ? null : 'adjust')}>
              تسوية
            </Button>
          )}
          {(openOrder || recognized) && (
            <Button variant="danger" icon={<Ban className="size-4" />} onClick={() => setPanel(panel === 'cancel' ? null : 'cancel')}>
              {recognized ? 'عكس وإلغاء الطلب' : 'إلغاء الطلب'}
            </Button>
          )}
        </div>
      )}
      {o.status === 'DELIVERED' && (
        <div className="mb-4 flex flex-wrap gap-2">
          <Button icon={<Coins className="size-4" />} onClick={() => setPanel(panel === 'payment' ? null : 'payment')}>
            دفعة / رد مبلغ
          </Button>
          <Button icon={<Scale className="size-4" />} onClick={() => setPanel(panel === 'adjust' ? null : 'adjust')}>
            تسوية (خصم / مرتجع)
          </Button>
          {(o.paid > 0 || o.remaining > 0 || o.profit !== 0 || (o.lines?.some((l) => l.state === 'CONSUMED') ?? false)) && (
            <Button variant="danger" icon={<Ban className="size-4" />} onClick={() => setPanel(panel === 'cancel' ? null : 'cancel')}>
              عكس وإلغاء الطلب (اتسجل بالغلط)
            </Button>
          )}
        </div>
      )}

      {panel === 'payment' && <PaymentPanel order={o} date={date} onDone={() => (setPanel(null), reload())} />}
      {panel === 'adjust' && <AdjustPanel order={o} date={date} onDone={() => (setPanel(null), reload())} />}
      {panel === 'cancel' && <CancelPanel order={o} date={date} onDone={() => (setPanel(null), reload())} />}

      {!!o.items?.length && (
        <div className="mb-4">
          <h4 className="mb-2 font-bold">القطع المطلوبة {!!o.from_app && <Badge tone="blue">اتسجل من برنامج العملاء</Badge>}</h4>
          <table className="tbl rounded-lg border border-ink-200">
            <thead>
              <tr>
                <th>القطعة</th>
                <th>القماش</th>
                <th>الأمتار</th>
                <th>السعر</th>
                <th>تكلفة الترزي</th>
                <th>ملاحظات</th>
              </tr>
            </thead>
            <tbody>
              {o.items.map((i) => (
                <tr key={i.id}>
                  <td className="font-semibold">{i.item_type}</td>
                  <td>
                    {i.fabric_source === 'CUSTOMER' ? <Badge>قماش العميل</Badge> : null} {i.fabric_name ?? '—'}
                    {i.sku && <span className="num text-xs text-ink-400"> {i.sku}</span>}
                  </td>
                  <td>{i.qty ? <Meters v={i.qty} /> : '—'}</td>
                  <td><Money v={i.price} /></td>
                  <td><Money v={i.tailor_fee} /></td>
                  <td className="text-xs text-ink-500">{i.notes}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <div>
          <h4 className="mb-2 font-bold">القماش</h4>
          {o.fabric_source === 'CUSTOMER' && <div className="mb-2"><Badge>القماش الأساسي من العميل</Badge></div>}
          {o.lines?.length ? (
            <table className="tbl rounded-lg border border-ink-200">
              <thead>
                <tr>
                  <th>القماش</th>
                  <th>الكمية</th>
                  <th>الحالة</th>
                  <th>التكلفة</th>
                </tr>
              </thead>
              <tbody>
                {o.lines.map((l) => (
                  <tr key={l.id}>
                    <td>{l.fabric_name}</td>
                    <td><Meters v={l.qty} /></td>
                    <td>
                      <Badge tone={l.state === 'CONSUMED' ? 'green' : l.state === 'RESERVED' ? 'blue' : l.state === 'WASTED' ? 'red' : 'gray'}>
                        {{ RESERVED: 'محجوز', CONSUMED: 'مستهلك', RETURNED: 'مُرجع للمخزن', WASTED: 'هالك', RELEASED: 'ملغي الحجز' }[l.state]}
                      </Badge>
                    </td>
                    <td>{l.cost != null ? <Money v={l.cost} /> : <span className="text-ink-400">≈ <Money v={l.estimated_cost} /></span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <Empty>لا يوجد قماش من المخزن</Empty>
          )}
          {o.measurements && (
            <>
              <h4 className="mb-1 mt-4 font-bold">المقاسات</h4>
              <p className="whitespace-pre-wrap rounded-lg bg-ink-50 p-3 text-sm">{o.measurements}</p>
            </>
          )}
          {o.notes && <p className="mt-2 text-sm text-ink-500">ملاحظات: {o.notes}</p>}
        </div>
        <div>
          <h4 className="mb-2 font-bold">القيود المالية</h4>
          {o.entries?.length ? (
            <table className="tbl rounded-lg border border-ink-200">
              <thead>
                <tr>
                  <th>التاريخ</th>
                  <th>القيد</th>
                  <th>الإيراد</th>
                  <th>التكلفة</th>
                  <th>الربح</th>
                </tr>
              </thead>
              <tbody>
                {o.entries.map((e) => (
                  <tr key={e.id}>
                    <td className="num">{e.business_date}</td>
                    <td>
                      {ENTRY_LABEL[e.kind]}
                      {e.note && e.kind !== 'RECOGNITION' && <div className="text-xs text-ink-400">{e.note}</div>}
                    </td>
                    <td><Money v={e.revenue} /></td>
                    <td><Money v={e.fabric_cost + e.tailoring_cost} /></td>
                    <td><Money v={e.profit} colored /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <Empty>لم يُحتسب ربح بعد — يُحتسب عند اكتمال البدلة</Empty>
          )}
          <h4 className="mb-2 mt-4 font-bold">مدفوعات العميل</h4>
          {o.payments?.length ? (
            <table className="tbl rounded-lg border border-ink-200">
              <tbody>
                {o.payments.map((p) => (
                  <tr key={p.id}>
                    <td className="num">{p.business_date}</td>
                    <td>{PAYMENT_LABEL[p.kind]}</td>
                    <td><Money v={p.amount} colored /></td>
                    <td className="text-xs text-ink-400">{p.note}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <Empty>لا توجد مدفوعات</Empty>
          )}
        </div>
      </div>
    </Modal>
  )
}

function Box({ label, v, text, tone }: { label: string; v?: number; text?: string; tone?: 'good' | 'bad' }) {
  return (
    <div className="rounded-lg bg-ink-50 p-3">
      <div className="text-xs text-ink-500">{label}</div>
      <div className={cx('num mt-1 text-right font-bold', tone === 'good' && 'text-emerald-700', tone === 'bad' && 'text-red-600')}>{text ?? formatEGP(v)}</div>
    </div>
  )
}

function PaymentPanel({ order, date, onDone }: { order: TailoringOrder; date: string; onDone: () => void }) {
  const [kind, setKind] = useState<'SET_PAID' | 'PAYMENT' | 'DEPOSIT' | 'REFUND'>('SET_PAID')
  const [amount, setAmount] = useState(toInputEGP(order.paid))
  const [note, setNote] = useState('')
  const { busy, run } = useAction()
  const due = order.paid + order.remaining
  const handleKindChange = (next: 'SET_PAID' | 'PAYMENT' | 'DEPOSIT' | 'REFUND') => {
    setKind(next)
    if (next === 'SET_PAID') setAmount(toInputEGP(order.paid))
    else if (next === 'REFUND') setAmount('')
    else setAmount(order.remaining > 0 ? toInputEGP(order.remaining) : '')
  }
  return (
    <div className="mb-4 flex flex-wrap items-end gap-2 rounded-lg border border-sky-200 bg-sky-50/50 p-3">
      <Field label="الإجراء">
        <Select value={kind} onChange={(e) => handleKindChange(e.target.value as typeof kind)} className="w-44">
          <option value="SET_PAID">تعديل إجمالي المدفوع</option>
          <option value="PAYMENT">إضافة دفعة</option>
          <option value="DEPOSIT">إضافة عربون</option>
          <option value="REFUND">رد مبلغ للعميل</option>
        </Select>
      </Field>
      <Field label={kind === 'SET_PAID' ? `المدفوع الجديد (الحالي ${formatEGP(order.paid)})` : 'المبلغ'}>
        <NumInput suffix="ج.م" value={amount} onChange={(e) => setAmount(e.target.value)} className="w-44" />
      </Field>
      <Field label="ملاحظة" className="flex-1">
        <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder={kind === 'SET_PAID' ? 'تعديل المبلغ المدفوع' : ''} />
      </Field>
      <Button
        variant="primary"
        loading={busy}
        onClick={() =>
          run(async () => {
            if (kind === 'SET_PAID') {
              const target = amount.trim() === '' ? 0 : parseEGP(amount, 'المدفوع الجديد')
              if (target > due) throw new Error(`المدفوع الجديد أكبر من سعر الطلب (${formatEGP(due)})`)
              const diff = target - order.paid
              if (diff === 0) throw new Error('المبلغ المدفوع هو نفسه الحالي بالفعل')
              await api('tailoring.payment', {
                id: order.id,
                date,
                kind: diff > 0 ? 'PAYMENT' : 'REFUND',
                amount: Math.abs(diff),
                note: note || 'تعديل إجمالي المدفوع'
              })
            } else {
              await api('tailoring.payment', { id: order.id, date, kind, amount: parseEGP(amount, 'المبلغ'), note: note || null })
            }
            notifyChanged()
            onDone()
          }, kind === 'SET_PAID' ? 'تم تعديل إجمالي المدفوع' : 'تم تسجيل الدفعة')
        }
      >
        حفظ
      </Button>
      <div className="w-full text-xs text-ink-500">
        {kind === 'SET_PAID'
          ? `اكتب إجمالي المبلغ اللي العميل دفعه فعلاً (من 0 لحد ${formatEGP(due)}) والسيستم هيحسب الفرق تلقائياً.`
          : 'المدفوعات حركة نقدية فقط ولا تغير ربح الطلب.'}
      </div>
    </div>
  )
}

function AdjustPanel({ order, date, onDone }: { order: TailoringOrder; date: string; onDone: () => void }) {
  const [rev, setRev] = useState('')
  const [cost, setCost] = useState('')
  const [dir, setDir] = useState<'-' | '+'>('-')
  const [note, setNote] = useState('')
  const { busy, run } = useAction()
  return (
    <div className="mb-4 rounded-lg border border-amber-200 bg-amber-50/50 p-3">
      <div className="mb-2 text-sm text-amber-800">
        التسوية تسجل بتاريخ {date} كقيد مستقل — مثل خصم للعميل بعد الاكتمال أو مرتجع أو تكلفة إضافية ظهرت لاحقاً. القيد الأصلي لا يتغير.
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <Field label="تغيير الإيراد">
          <div className="flex gap-1">
            <Select value={dir} onChange={(e) => setDir(e.target.value as '-' | '+')} className="w-24">
              <option value="-">خصم −</option>
              <option value="+">زيادة +</option>
            </Select>
            <NumInput suffix="ج.م" value={rev} onChange={(e) => setRev(e.target.value)} className="w-36" />
          </div>
        </Field>
        <Field label="تكلفة تفصيل إضافية">
          <NumInput suffix="ج.م" value={cost} onChange={(e) => setCost(e.target.value)} className="w-36" />
        </Field>
        <Field label="السبب *" className="flex-1">
          <Input value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        <Button
          variant="primary"
          loading={busy}
          onClick={() =>
            run(async () => {
              const r = rev ? parseEGP(rev, 'الإيراد') : 0
              await api('tailoring.adjust', { id: order.id, date, revenueDelta: dir === '-' ? -r : r, tailoringCostDelta: cost ? parseEGP(cost, 'التكلفة') : 0, note })
              notifyChanged()
              onDone()
            }, 'تم تسجيل التسوية')
          }
        >
          تسجيل التسوية
        </Button>
      </div>
    </div>
  )
}

function CancelPanel({ order, date, onDone }: { order: TailoringOrder; date: string; onDone: () => void }) {
  const recognized = order.status === 'COMPLETED' || order.status === 'DELIVERED'
  const cut = order.lines?.some((l) => l.state === 'CONSUMED')
  const [action, setAction] = useState<'RETURN' | 'WASTE'>('RETURN')
  const [sunk, setSunk] = useState('')
  const [reason, setReason] = useState(recognized ? 'طلب مسجل بالغلط' : '')
  const [refund, setRefund] = useState(true)
  const { confirm } = useUi()
  const { busy, run } = useAction()
  if (recognized) {
    return (
      <div className="mb-4 rounded-lg border border-red-200 bg-red-50/50 p-3">
        <div className="mb-2 text-sm font-semibold text-red-800">
          عكس وإلغاء الطلب بالكامل: سيتم تصفير الإيراد والربح وحق الترزي وتكلفة القماش، ورد المدفوع ({formatEGP(order.paid)})، وإرجاع أي قماش مسحوب إلى المخزن تلقائياً.
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="السبب *" className="flex-1">
            <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="مثلاً: طلب مكرر أو مسجل بالغلط" />
          </Field>
          <Button
            variant="danger"
            loading={busy}
            onClick={async () => {
              if (
                await confirm({
                  title: `عكس وإلغاء الطلب ${order.order_no}`,
                  body: 'سيتم عكس كل الأرقام المالية للطلب لتصبح صفر، وإرجاع القماش للمخزن إن وجد. هل أنت متأكد؟',
                  confirmText: 'تأكيد العكس والإلغاء',
                  danger: true
                })
              )
                run(async () => {
                  await api('tailoring.cancel', { id: order.id, date, reason: reason.trim() || 'طلب مسجل بالغلط', fabricAction: 'RETURN', sunkCost: 0, refundDeposit: true })
                  notifyChanged()
                  onDone()
                }, `تم عكس وإلغاء الطلب ${order.order_no} وإرجاع القماش للمخزن`)
            }}
          >
            تأكيد العكس والإلغاء
          </Button>
        </div>
      </div>
    )
  }
  return (
    <div className="mb-4 rounded-lg border border-red-200 bg-red-50/40 p-3">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        {cut ? (
          <Field label="القماش المقصوص">
            <Select value={action} onChange={(e) => setAction(e.target.value as 'RETURN' | 'WASTE')}>
              <option value="RETURN">يرجع للمخزن (بنفس التكلفة)</option>
              <option value="WASTE">هالك — يُحسب خسارة</option>
            </Select>
          </Field>
        ) : (
          <div className="text-sm text-ink-500">سيتم إلغاء حجز القماش فقط (لم يُقص بعد).</div>
        )}
        <Field label="تكاليف مدفوعة لن تُسترد" hint="مثل حق الترزي المدفوع">
          <NumInput suffix="ج.م" value={sunk} onChange={(e) => setSunk(e.target.value)} />
        </Field>
        <Field label="سبب الإلغاء *">
          <Input value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
        <label className="flex items-center gap-2 self-end pb-2 text-sm">
          <input type="checkbox" checked={refund} onChange={(e) => setRefund(e.target.checked)} /> رد المدفوع ({formatEGP(order.paid)})
        </label>
      </div>
      <div className="mt-3 flex justify-end">
        <Button
          variant="danger"
          loading={busy}
          onClick={async () => {
            if (await confirm({ title: 'إلغاء الطلب', body: 'لا يمكن التراجع عن إلغاء الطلب. أي خسارة (قماش هالك أو تكاليف مدفوعة) ستظهر في تقرير يوم الإلغاء.', confirmText: 'إلغاء الطلب', danger: true }))
              run(async () => {
                await api('tailoring.cancel', { id: order.id, date, reason, fabricAction: action, sunkCost: sunk ? parseEGP(sunk, 'التكاليف') : 0, refundDeposit: refund })
                notifyChanged()
                onDone()
              }, 'تم إلغاء الطلب')
          }}
        >
          تأكيد الإلغاء
        </Button>
      </div>
    </div>
  )
}

/** Order detail opened from other screens (Customers / Transactions): supports full editing of every suit, price, paid amount, and status. */
export function OrderDetailStandalone({ id, onClose }: { id: number; onClose: () => void }) {
  const [editing, setEditing] = useState<TailoringOrder | null>(null)
  if (editing) {
    return (editing.items?.length ?? 0) > 0 ? (
      <ItemsOrderForm order={editing} onClose={() => setEditing(null)} onSaved={() => setEditing(null)} />
    ) : (
      <OrderForm order={editing} onClose={() => setEditing(null)} onSaved={() => setEditing(null)} />
    )
  }
  return <OrderDetail id={id} onClose={onClose} onEdit={(o) => setEditing(o)} closeOnEdit={false} />
}
