import { useMemo, useState } from 'react'
import { ImageDown, MessageCircle, Pencil, Plus, Printer, Search, Smartphone } from 'lucide-react'
import type { Customer, Paged, TailoringOrder } from '@shared/types'
import { LOWER_KEYS, MEASUREMENT_LABELS, UPPER_KEYS, parseMeasurements, type MeasurementKey, type Measurements } from '@shared/measurements'
import { formatEGP } from '@shared/money'
import { api, notifyChanged, useAsync, useDebounced } from '../lib/api'
import { STATUS_LABEL, STATUS_TONE } from '../lib/labels'
import { Badge, Button, Card, Empty, Field, Input, Loading, Modal, Money, PageHeader, Pagination, Textarea, cx, useAction } from '../components/ui'
import { OrderDetailStandalone } from './Tailoring'

/** WhatsApp wants the number with the country code and digits only (Egypt: 20). */
export function whatsappUrl(phone: string | null | undefined): string | null {
  let d = String(phone ?? '').replace(/\D/g, '')
  if (!d) return null
  if (d.startsWith('00')) d = d.slice(2)
  if (d.startsWith('0')) d = '20' + d.slice(1)
  else if (d.length === 10 && d.startsWith('1')) d = '20' + d
  return `https://wa.me/${d}`
}

export function Customers() {
  const [page, setPage] = useState(1)
  const [search, setSearch] = useState('')
  const [open, setOpen] = useState<number | null>(null)
  const [form, setForm] = useState<Customer | 'new' | null>(null)
  const q = useDebounced(search)
  const list = useAsync(() => api<Paged<Customer>>('customers.list', { page, pageSize: 50, search: q || null }), [page, q])

  return (
    <>
      <PageHeader
        title="العملاء"
        subtitle="المقاسات والترزية وكل طلبات العميل — نفس العملاء اللي في برنامج إدارة العملاء على الكمبيوتر والموبايل"
        actions={
          <Button variant="brand" icon={<Plus className="size-4" />} onClick={() => setForm('new')}>
            عميل جديد
          </Button>
        }
      />
      <Card pad={false}>
        <div className="flex flex-wrap items-center gap-2 border-b border-ink-100 p-3">
          <div className="relative w-72">
            <Search className="absolute right-3 top-3 size-4 text-ink-300" />
            <Input className="pr-9" placeholder="دور بالاسم أو الموبايل" value={search} onChange={(e) => (setSearch(e.target.value), setPage(1))} />
          </div>
        </div>
        {list.loading && !list.data ? (
          <Loading />
        ) : !list.data?.rows.length ? (
          <Empty>لا يوجد عملاء</Empty>
        ) : (
          <>
            <table className="tbl">
              <thead>
                <tr>
                  <th>العميل</th>
                  <th>الموبايل</th>
                  <th>الطلبات</th>
                  <th>آخر طلب</th>
                  <th>إجمالي الطلبات</th>
                  <th>المدفوع</th>
                  <th>المتبقي</th>
                </tr>
              </thead>
              <tbody>
                {list.data.rows.map((c) => (
                  <tr key={c.id} className="clickable" onClick={() => setOpen(c.id)}>
                    <td className="font-semibold">
                      {c.name} {c.app_id && <Smartphone className="inline size-3.5 text-ink-300" aria-label="من برنامج العملاء" />}
                    </td>
                    <td className="num text-ink-500">{c.phone ?? '—'}</td>
                    <td className="num">
                      {c.orders}
                      {c.open_orders > 0 && <span className="text-xs text-sky-700"> ({c.open_orders} مفتوح)</span>}
                    </td>
                    <td className="num text-ink-500">{c.last_order ?? '—'}</td>
                    <td><Money v={c.total} /></td>
                    <td><Money v={c.paid} /></td>
                    <td>{c.remaining > 0 ? <Money v={c.remaining} className="font-semibold text-amber-700" /> : <span className="text-ink-300">—</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <Pagination page={page} pageSize={50} total={list.data.total} onPage={setPage} />
          </>
        )}
      </Card>
      {open && <CustomerDetail id={open} onClose={() => setOpen(null)} onEdit={(c) => setForm(c)} />}
      {form && <CustomerForm customer={form === 'new' ? undefined : form} onClose={() => setForm(null)} onSaved={(id) => setOpen(id)} />}
    </>
  )
}

// ---------------------------------------------------------------- detail
function CustomerDetail({ id, onClose, onEdit }: { id: number; onClose: () => void; onEdit: (c: Customer) => void }) {
  const { data: c } = useAsync(() => api<Customer>('customers.get', id), [id])
  const orders = useAsync(() => api<Paged<TailoringOrder>>('tailoring.list', { customerId: id, page: 1, pageSize: 200 }), [id])
  const [order, setOrder] = useState<number | null>(null)
  const { busy, run } = useAction()
  if (!c) return null
  const m = parseMeasurements(c.measurements)
  const wa = whatsappUrl(c.phone)
  // the picture opens its folder after saving, so no message is needed
  const print = (as: 'paper' | 'image') => run(() => api<string | boolean | null>('customers.print', { id: c.id, as }))

  return (
    <Modal open onClose={onClose} width="max-w-5xl" title={<span className="flex items-center gap-3">{c.name}{c.app_id && <Badge tone="blue">من برنامج العملاء</Badge>}</span>}>
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <span className="num text-ink-500">{c.phone ?? 'من غير موبايل'}</span>
        <div className="flex-1" />
        {wa && (
          <Button icon={<MessageCircle className="size-4 text-emerald-600" />} onClick={() => window.open(wa, '_blank')}>
            واتساب
          </Button>
        )}
        <Button icon={<Printer className="size-4" />} loading={busy} onClick={() => print('paper')}>
          طباعة ورقة المقاسات
        </Button>
        <Button icon={<ImageDown className="size-4" />} loading={busy} onClick={() => print('image')}>
          حفظ المقاسات كصورة
        </Button>
        <Button icon={<Pencil className="size-4" />} onClick={() => (onClose(), onEdit(c))}>
          تعديل البيانات
        </Button>
      </div>

      <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-4">
        <Box label="عدد الطلبات" text={String(c.orders)} />
        <Box label="إجمالي الطلبات" text={formatEGP(c.total)} />
        <Box label="المدفوع" text={formatEGP(c.paid)} />
        <Box label="المتبقي على العميل" text={formatEGP(c.remaining)} tone={c.remaining > 0 ? 'bad' : undefined} />
      </div>

      <div className="mb-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
        <MeasurementView title="الجاكيت (الجزء العلوي)" keys={UPPER_KEYS} m={m} notes={c.jacket_notes} tailor={c.jacket_tailor} />
        <MeasurementView title="البنطلون (الجزء السفلي)" keys={LOWER_KEYS} m={m} notes={c.trouser_notes} tailor={c.trouser_tailor} />
      </div>
      {(c.shirt_tailor || c.notes) && (
        <div className="mb-4 rounded-lg bg-ink-50 p-3 text-sm">
          {c.shirt_tailor && <div>ترزي القميص: <b>{c.shirt_tailor}</b></div>}
          {c.notes && <div>ملاحظات: {c.notes}</div>}
        </div>
      )}

      <h4 className="mb-2 font-bold">طلبات التفصيل</h4>
      {!orders.data ? (
        <Loading />
      ) : !orders.data.rows.length ? (
        <Empty>مفيش طلبات لسه</Empty>
      ) : (
        <table className="tbl rounded-lg border border-ink-200">
          <thead>
            <tr>
              <th>الطلب</th>
              <th>القطع</th>
              <th>تاريخ الطلب</th>
              <th>السعر</th>
              <th>المدفوع</th>
              <th>المتبقي</th>
              <th>الحالة</th>
            </tr>
          </thead>
          <tbody>
            {orders.data.rows.map((o) => (
              <tr key={o.id} className="clickable" onClick={() => setOrder(o.id)}>
                <td className="num font-semibold">{o.order_no}</td>
                <td>{o.item_types || o.description || '—'}</td>
                <td className="num text-ink-500">{o.order_date}</td>
                <td><Money v={o.suit_price} /></td>
                <td><Money v={o.paid} /></td>
                <td>{o.remaining > 0 ? <Money v={o.remaining} className="font-semibold text-amber-700" /> : <span className="text-ink-300">—</span>}</td>
                <td><Badge tone={STATUS_TONE[o.status]}>{STATUS_LABEL[o.status]}</Badge></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {order && <OrderDetailStandalone id={order} onClose={() => setOrder(null)} />}
    </Modal>
  )
}

function MeasurementView({ title, keys, m, notes, tailor }: { title: string; keys: readonly MeasurementKey[]; m: Measurements; notes: string | null; tailor: string | null }) {
  return (
    <div className="rounded-lg border border-ink-200 p-3">
      <h4 className="mb-2 font-bold">{title}</h4>
      <div className="grid grid-cols-3 gap-2">
        {keys.map((k) => (
          <div key={k} className="rounded-md bg-ink-50 px-2 py-1.5">
            <div className="text-[11px] text-ink-500">{MEASUREMENT_LABELS[k]}</div>
            <div className={cx('num text-right font-bold', !m[k] && 'text-ink-300')}>{m[k] || '—'}</div>
          </div>
        ))}
      </div>
      {notes && <div className="mt-2 text-sm">ملاحظات: {notes}</div>}
      {tailor && <div className="mt-1 text-sm text-ink-500">الترزي: {tailor}</div>}
    </div>
  )
}

function Box({ label, text, tone }: { label: string; text: string; tone?: 'bad' }) {
  return (
    <div className="rounded-lg bg-ink-50 p-3">
      <div className="text-xs text-ink-500">{label}</div>
      <div className={cx('num mt-1 text-right font-bold', tone === 'bad' && 'text-red-600')}>{text}</div>
    </div>
  )
}

// ---------------------------------------------------------------- add / edit
export function MeasurementInputs({ value, onChange }: { value: Measurements; onChange: (m: Measurements) => void }) {
  const grid = (title: string, keys: readonly MeasurementKey[]) => (
    <div>
      <h5 className="mb-2 border-r-4 border-brand-500 pr-2 text-sm font-bold">{title}</h5>
      <div className="grid grid-cols-3 gap-3">
        {keys.map((k) => (
          <Field key={k} label={MEASUREMENT_LABELS[k]}>
            <Input dir="ltr" className="num text-left" value={value[k] ?? ''} onChange={(e) => onChange({ ...value, [k]: e.target.value })} />
          </Field>
        ))}
      </div>
    </div>
  )
  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
      {grid('الجزء العلوي (الجاكيت)', UPPER_KEYS)}
      {grid('الجزء السفلي (البنطلون)', LOWER_KEYS)}
    </div>
  )
}

function Section({ step, title, children }: { step: number; title: string; children: React.ReactNode }) {
  return (
    <section className="mb-4 rounded-xl border border-ink-200 p-4">
      <h4 className="mb-3 flex items-center gap-2 font-bold">
        <span className="grid size-6 place-items-center rounded-full bg-brand-500 text-xs text-white">{step}</span>
        {title}
      </h4>
      {children}
    </section>
  )
}

export function CustomerForm({ customer, onClose, onSaved }: { customer?: Customer; onClose: () => void; onSaved: (id: number) => void }) {
  const [v, setV] = useState({
    name: customer?.name ?? '',
    phone: customer?.phone ?? '',
    notes: customer?.notes ?? '',
    jacketNotes: customer?.jacket_notes ?? '',
    trouserNotes: customer?.trouser_notes ?? '',
    jacketTailor: customer?.jacket_tailor ?? '',
    trouserTailor: customer?.trouser_tailor ?? '',
    shirtTailor: customer?.shirt_tailor ?? ''
  })
  const [m, setM] = useState<Measurements>(() => parseMeasurements(customer?.measurements))
  const [errors, setErrors] = useState<Record<string, string>>({})
  const set = (k: keyof typeof v) => (e: { target: { value: string } }) => setV({ ...v, [k]: e.target.value })
  const { busy, run } = useAction()
  const phoneOk = useMemo(() => !v.phone.trim() || /^\+?[\d\s-]{6,20}$/.test(v.phone.trim()), [v.phone])

  const save = () => {
    const e: Record<string, string> = {}
    if (!v.name.trim()) e.name = 'اكتب اسم العميل'
    if (!phoneOk) e.phone = 'رقم الموبايل لازم يكون أرقام بس'
    setErrors(e)
    if (Object.keys(e).length) return
    void run(async () => {
      const r = await api<{ id: number }>('customers.save', {
        id: customer?.id ?? null,
        name: v.name.trim(),
        phone: v.phone.trim() || null,
        notes: v.notes || null,
        measurements: m,
        jacketNotes: v.jacketNotes,
        trouserNotes: v.trouserNotes,
        jacketTailor: v.jacketTailor,
        trouserTailor: v.trouserTailor,
        shirtTailor: v.shirtTailor
      })
      notifyChanged()
      onClose()
      onSaved(r.id)
    }, customer ? 'تم حفظ بيانات العميل' : 'تمت إضافة العميل')
  }

  return (
    <Modal
      open
      onClose={onClose}
      width="max-w-4xl"
      title={customer ? `تعديل بيانات ${customer.name}` : 'عميل جديد'}
      footer={
        <>
          <Button onClick={onClose}>إلغاء</Button>
          <Button variant="brand" loading={busy} onClick={save}>
            {customer ? 'حفظ التعديلات' : 'حفظ العميل'}
          </Button>
        </>
      }
    >
      <p className="mb-3 text-xs text-ink-500">الخانات اللي عليها * لازم تتملي.</p>
      <Section step={1} title="بيانات العميل">
        <div className="grid grid-cols-2 gap-4">
          <Field label="اسم العميل *" error={errors.name}>
            <Input value={v.name} onChange={set('name')} autoFocus />
          </Field>
          <Field label="رقم الموبايل" error={errors.phone} hint="مثلاً: 01001234567">
            <Input dir="ltr" value={v.phone} onChange={set('phone')} />
          </Field>
          <Field label="ملاحظات عن العميل" className="col-span-2">
            <Input value={v.notes} onChange={set('notes')} />
          </Field>
        </div>
      </Section>
      <Section step={2} title="المقاسات">
        <MeasurementInputs value={m} onChange={setM} />
        <div className="mt-3 grid grid-cols-2 gap-4">
          <Field label="ملاحظات الجاكيت">
            <Textarea value={v.jacketNotes} onChange={set('jacketNotes')} placeholder="مثلاً: كتف مايل، بطن بارزة..." />
          </Field>
          <Field label="ملاحظات البنطلون">
            <Textarea value={v.trouserNotes} onChange={set('trouserNotes')} placeholder="مثلاً: من غير ثنية..." />
          </Field>
        </div>
      </Section>
      <Section step={3} title="الترزية (اختياري)">
        <div className="grid grid-cols-3 gap-4">
          <Field label="ترزي الجاكيت">
            <Input value={v.jacketTailor} onChange={set('jacketTailor')} />
          </Field>
          <Field label="ترزي البنطلون">
            <Input value={v.trouserTailor} onChange={set('trouserTailor')} />
          </Field>
          <Field label="ترزي القميص">
            <Input value={v.shirtTailor} onChange={set('shirtTailor')} />
          </Field>
        </div>
      </Section>
    </Modal>
  )
}
