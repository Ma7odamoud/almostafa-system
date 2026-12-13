import { useMemo, useState } from 'react'
import { Combine, ImageDown, Scissors, MessageCircle, Pencil, Plus, Printer, Search, Smartphone, Trash2, Users, X } from 'lucide-react'
import type { Customer, CustomerDuplicateGroup, CustomerRemoveResult, Lookup, Paged, TailoringOrder } from '@shared/types'
import { LOWER_KEYS, MEASUREMENT_LABELS, UPPER_KEYS, parseMeasurements, type MeasurementKey, type Measurements } from '@shared/measurements'
import { formatEGP } from '@shared/money'
import { api, notifyChanged, useAsync, useDebounced } from '../lib/api'
import { STATUS_LABEL, STATUS_TONE } from '../lib/labels'
import { Badge, Button, Card, Empty, Field, Input, Loading, Modal, Money, PageHeader, Pagination, Textarea, cx, useAction, useUi } from '../components/ui'
import { ItemsOrderForm, OrderDetailStandalone } from './Tailoring'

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
  const [picked, setPicked] = useState<Map<number, Customer>>(new Map())
  const [merging, setMerging] = useState<Customer[] | null>(null)
  const [dupes, setDupes] = useState(false)
  const [orderFor, setOrderFor] = useState<Lookup | null>(null)
  const removeCustomers = useRemoveCustomers()
  const rows = list.data?.rows ?? []
  const pickedHere = rows.filter((c) => picked.has(c.id)).length
  const toggle = (c: Customer) =>
    setPicked((p) => {
      const n = new Map(p)
      if (n.has(c.id)) n.delete(c.id)
      else n.set(c.id, c)
      return n
    })
  const toggleAll = () =>
    setPicked((p) => {
      const n = new Map(p)
      if (pickedHere === rows.length) rows.forEach((c) => n.delete(c.id))
      else rows.forEach((c) => n.set(c.id, c))
      return n
    })
  const removePicked = async () => {
    const r = await removeCustomers([...picked.values()])
    if (!r) return
    setPicked(new Map())
    list.reload()
  }

  return (
    <>
      <PageHeader
        title="العملاء"
        subtitle="المقاسات والترزية وكل طلبات العميل — نفس العملاء اللي في برنامج إدارة العملاء على الكمبيوتر والموبايل"
        actions={
          <>
            <Button icon={<Users className="size-4" />} onClick={() => setDupes(true)}>
              العملاء المكررين
            </Button>
            <Button variant="brand" icon={<Plus className="size-4" />} onClick={() => setForm('new')}>
              عميل جديد
            </Button>
          </>
        }
      />
      <Card pad={false}>
        <div className="flex flex-wrap items-center gap-2 border-b border-ink-100 p-3">
          <div className="relative w-72">
            <Search className="absolute right-3 top-3 size-4 text-ink-300" />
            <Input className="pr-9" placeholder="دور بالاسم أو الموبايل" value={search} onChange={(e) => (setSearch(e.target.value), setPage(1))} />
          </div>
          {picked.size > 0 && (
            <>
              <div className="flex-1" />
              <span className="text-sm text-ink-500">محدد {picked.size} عميل</span>
              <Button size="sm" variant="ghost" icon={<X className="size-4" />} onClick={() => setPicked(new Map())}>
                إلغاء التحديد
              </Button>
              {picked.size > 1 && (
                <Button size="sm" icon={<Combine className="size-4" />} onClick={() => setMerging([...picked.values()])}>
                  دمج المحدد في عميل واحد
                </Button>
              )}
              <Button size="sm" variant="danger" icon={<Trash2 className="size-4" />} onClick={removePicked}>
                مسح المحدد ({picked.size})
              </Button>
            </>
          )}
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
                  <th className="w-10">
                    <input
                      type="checkbox"
                      className="size-4 cursor-pointer accent-navy-600 align-middle"
                      aria-label="تحديد كل العملاء في الصفحة"
                      checked={rows.length > 0 && pickedHere === rows.length}
                      ref={(el) => {
                        if (el) el.indeterminate = pickedHere > 0 && pickedHere < rows.length
                      }}
                      onChange={toggleAll}
                    />
                  </th>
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
                  <tr key={c.id} className={cx('clickable', picked.has(c.id) && 'bg-red-50/60')} onClick={() => setOpen(c.id)}>
                    <td onClick={(e) => e.stopPropagation()}>
                      <input type="checkbox" className="size-4 cursor-pointer accent-navy-600 align-middle" aria-label={`تحديد ${c.name}`} checked={picked.has(c.id)} onChange={() => toggle(c)} />
                    </td>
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
      {open && (
        <CustomerDetail
          id={open}
          onClose={() => setOpen(null)}
          onEdit={(c) => setForm(c)}
          onNewOrder={(c) => setOrderFor({ id: c.id, name: c.name, phone: c.phone })}
          onRemove={async (c) => {
            const r = await removeCustomers([c])
            if (r?.deleted.length) {
              setOpen(null)
              setPicked((p) => {
                const n = new Map(p)
                n.delete(c.id)
                return n
              })
              list.reload()
            }
          }}
        />
      )}
      {merging && (
        <MergeModal
          customers={merging}
          onClose={() => setMerging(null)}
          onDone={() => {
            setMerging(null)
            setPicked(new Map())
          }}
        />
      )}
      {dupes && <DuplicatesModal onClose={() => setDupes(false)} />}
      {form && (
        <CustomerForm
          customer={form === 'new' ? undefined : form}
          onClose={() => setForm(null)}
          onSaved={(id) => setOpen(id)}
          onSavedWithOrder={(c) => setOrderFor(c)}
        />
      )}
      {orderFor && <ItemsOrderForm customer={orderFor} onClose={() => setOrderFor(null)} onSaved={() => setOpen(orderFor.id)} />}
    </>
  )
}

// ---------------------------------------------------------------- delete
/** Asks, deletes, and says what happened (customers with invoices or orders are kept). */
function useRemoveCustomers() {
  const { confirm, toast } = useUi()
  return async (list: Customer[]): Promise<CustomerRemoveResult | null> => {
    if (!list.length) return null
    const withOpen = list.filter((c) => c.open_orders > 0 || c.remaining > 0)
    const names = list.slice(0, 8).map((c) => c.name)
    const ok = await confirm({
      title: list.length === 1 ? `مسح العميل «${list[0].name}»` : `مسح ${list.length} عميل`,
      danger: true,
      confirmText: list.length === 1 ? 'امسح العميل' : `امسح ${list.length} عميل`,
      body: (
        <div>
          {list.length > 1 && (
            <div className="mb-2">
              {names.join('، ')}
              {list.length > names.length && ` و${list.length - names.length} غيرهم`}
            </div>
          )}
          <div>المسح نهائي، ومش هينفع ترجعه. العميل هيتمسح من السيستم ومن برنامج العملاء على الكمبيوتر والموبايل.</div>
          {withOpen.length > 0 && (
            <div className="mt-2 text-amber-700">
              {withOpen.length === 1 ? `«${withOpen[0].name}» عليه طلب مفتوح أو متبقي فلوس، فمش هيتمسح.` : `${withOpen.length} منهم عليهم طلبات مفتوحة أو متبقي فلوس، فمش هيتمسحوا.`}
            </div>
          )}
        </div>
      )
    })
    if (!ok) return null
    try {
      const r = await api<CustomerRemoveResult>('customers.remove', { ids: list.map((c) => c.id) })
      notifyChanged()
      if (r.kept.length && !r.deleted.length) toast(r.kept.length === 1 ? `ما اتمسحش: «${r.kept[0].name}» ${r.kept[0].reason}` : `ما اتمسحش حد: كلهم عليهم طلبات مفتوحة أو متبقي فلوس`, 'err')
      else if (r.kept.length) toast(`اتمسح ${r.deleted.length} عميل، وفضل ${r.kept.length} عليهم طلبات مفتوحة أو متبقي فلوس`)
      else toast(r.deleted.length === 1 ? 'العميل اتمسح' : `اتمسح ${r.deleted.length} عميل`)
      return r
    } catch (e) {
      toast((e as Error).message, 'err')
      return null
    }
  }
}

// ---------------------------------------------------------------- merge
function measurementCount(c: Customer): number {
  return Object.keys(parseMeasurements(c.measurements)).length
}

/** Who stays by default: the one with orders, then the one with measurements, then the oldest. */
function defaultKeep(list: Customer[]): number {
  return [...list].sort((a, b) => b.orders - a.orders || measurementCount(b) - measurementCount(a) || a.id - b.id)[0].id
}

function MergeChoice({ customers, keep, onKeep }: { customers: Customer[]; keep: number; onKeep: (id: number) => void }) {
  return (
    <table className="tbl rounded-lg border border-ink-200">
      <thead>
        <tr>
          <th className="w-24">يفضل</th>
          <th>العميل</th>
          <th>الموبايل</th>
          <th>الطلبات</th>
          <th>المقاسات</th>
        </tr>
      </thead>
      <tbody>
        {customers.map((c) => (
          <tr key={c.id} className={cx('clickable', keep === c.id && 'bg-emerald-50')} onClick={() => onKeep(c.id)}>
            <td>
              <input type="radio" className="size-4 accent-navy-600 align-middle" checked={keep === c.id} onChange={() => onKeep(c.id)} aria-label={`يفضل ${c.name}`} />
            </td>
            <td className="font-semibold">
              {c.name} {c.app_id && <Smartphone className="inline size-3.5 text-ink-300" aria-label="من برنامج العملاء" />}
            </td>
            <td className="num text-ink-500">{c.phone ?? '—'}</td>
            <td className="num">{c.orders}</td>
            <td className="num">{measurementCount(c) ? `${measurementCount(c)} مقاس` : '—'}</td>
          </tr>
        ))}
      </tbody>
    </table>
  )
}

const MERGE_NOTE = 'الطلبات كلها هتتنقل للعميل اللي هيفضل، وأي مقاس أو موبايل أو ملاحظة ناقصة عنده هتتاخد من التانيين، وبعدين التانيين يتمسحوا. ده بيحصل في السيستم وبرنامج العملاء.'

function MergeModal({ customers, onClose, onDone }: { customers: Customer[]; onClose: () => void; onDone: () => void }) {
  const [keep, setKeep] = useState(() => defaultKeep(customers))
  const { busy, run } = useAction()
  const go = () =>
    run(async () => {
      await api('customers.merge', { keepId: keep, ids: customers.map((c) => c.id) })
      notifyChanged()
      onDone()
    }, `اتدمج ${customers.length} عميل في عميل واحد`)
  return (
    <Modal
      open
      onClose={onClose}
      width="max-w-3xl"
      title={`دمج ${customers.length} عميل في عميل واحد`}
      footer={
        <>
          <Button onClick={onClose}>تراجع</Button>
          <Button variant="primary" icon={<Combine className="size-4" />} loading={busy} onClick={go}>
            ادمجهم
          </Button>
        </>
      }
    >
      <p className="mb-3 text-sm text-ink-600">اختار العميل اللي هيفضل. {MERGE_NOTE}</p>
      <MergeChoice customers={customers} keep={keep} onKeep={setKeep} />
    </Modal>
  )
}

function DuplicatesModal({ onClose }: { onClose: () => void }) {
  const groups = useAsync(() => api<CustomerDuplicateGroup[]>('customers.duplicates'), [])
  const [keep, setKeep] = useState<Record<string, number>>({})
  const [doing, setDoing] = useState<string | 'all' | null>(null)
  const { run } = useAction()
  const list = groups.data ?? []
  const keepOf = (g: CustomerDuplicateGroup) => keep[g.name] ?? defaultKeep(g.customers)
  const mergeOne = (g: CustomerDuplicateGroup) => api('customers.merge', { keepId: keepOf(g), ids: g.customers.map((c) => c.id) })
  const one = async (g: CustomerDuplicateGroup) => {
    setDoing(g.name)
    await run(async () => {
      await mergeOne(g)
      notifyChanged()
    }, `اتدمج «${g.name}»`)
    setDoing(null)
  }
  const all = async () => {
    setDoing('all')
    await run(async () => {
      let n = 0
      try {
        for (const g of list) {
          await mergeOne(g)
          n++
        }
      } finally {
        if (n) notifyChanged()
      }
    }, `اتدمجت ${list.length} مجموعة`)
    setDoing(null)
  }
  return (
    <Modal
      open
      onClose={onClose}
      width="max-w-4xl"
      title="العملاء المكررين (نفس الاسم)"
      footer={
        <>
          <Button onClick={onClose}>قفل</Button>
          {list.length > 1 && (
            <Button variant="primary" icon={<Combine className="size-4" />} loading={doing === 'all'} disabled={!!doing} onClick={all}>
              ادمج الكل ({list.length})
            </Button>
          )}
        </>
      }
    >
      {!groups.data ? (
        <Loading />
      ) : !list.length ? (
        <Empty>مفيش عملاء مكررين بنفس الاسم</Empty>
      ) : (
        <>
          <p className="mb-3 text-sm text-ink-600">
            دول عملاء ليهم نفس الاسم. راجع كل مجموعة، واختار العميل اللي هيفضل (اختارنالك اللي عليه طلبات)، ولو اتنين بنفس الاسم وهما شخصين مختلفين ما تدمجهمش. {MERGE_NOTE}
          </p>
          <div className="space-y-4">
            {list.map((g) => (
              <div key={g.name} className="rounded-lg border border-ink-200 p-3">
                <div className="mb-2 flex items-center gap-2">
                  <b>{g.name}</b>
                  <span className="text-sm text-ink-500">({g.customers.length} مرات)</span>
                  <div className="flex-1" />
                  <Button size="sm" icon={<Combine className="size-4" />} loading={doing === g.name} disabled={!!doing} onClick={() => one(g)}>
                    ادمجهم
                  </Button>
                </div>
                <MergeChoice customers={g.customers} keep={keepOf(g)} onKeep={(id) => setKeep((k) => ({ ...k, [g.name]: id }))} />
              </div>
            ))}
          </div>
        </>
      )}
    </Modal>
  )
}

// ---------------------------------------------------------------- detail
function CustomerDetail({ id, onClose, onEdit, onNewOrder, onRemove }: { id: number; onClose: () => void; onEdit: (c: Customer) => void; onNewOrder: (c: Customer) => void; onRemove: (c: Customer) => void }) {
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
        <Button variant="brand" icon={<Scissors className="size-4" />} onClick={() => (onClose(), onNewOrder(c))}>
          طلب تفصيل جديد
        </Button>
        <Button variant="danger" icon={<Trash2 className="size-4" />} onClick={() => onRemove(c)}>
          مسح العميل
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

      <h4 className="mb-2 font-bold">طلبات التفصيل <span className="text-xs font-normal text-ink-400">(اضغط على أي طلب لتعديل السعر أو سعر كل بدلة أو المدفوع أو التسليم)</span></h4>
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
              <th>التسليم</th>
              <th>السعر</th>
              <th>المدفوع</th>
              <th>المتبقي</th>
              <th>الحالة</th>
              <th className="w-24">تحكم</th>
            </tr>
          </thead>
          <tbody>
            {orders.data.rows.map((o) => (
              <tr key={o.id} className="clickable" onClick={() => setOrder(o.id)}>
                <td className="num font-semibold">{o.order_no}</td>
                <td>{o.item_types || o.description || '—'}</td>
                <td className="num text-ink-500">{o.order_date}</td>
                <td className="num text-ink-500">{o.due_date ?? '—'}</td>
                <td><Money v={o.suit_price} /></td>
                <td><Money v={o.paid} /></td>
                <td>{o.remaining > 0 ? <Money v={o.remaining} className="font-semibold text-amber-700" /> : <span className="text-ink-300">—</span>}</td>
                <td><Badge tone={STATUS_TONE[o.status]}>{STATUS_LABEL[o.status]}</Badge></td>
                <td onClick={(e) => e.stopPropagation()}>
                  <Button size="sm" icon={<Pencil className="size-3.5" />} onClick={() => setOrder(o.id)}>
                    تحكم
                  </Button>
                </td>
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

export function CustomerForm({
  customer,
  onClose,
  onSaved,
  onSavedWithOrder
}: {
  customer?: Customer
  onClose: () => void
  onSaved: (id: number) => void
  /** when given, a second button saves the customer and opens a new tailoring order for them */
  onSavedWithOrder?: (c: Lookup) => void
}) {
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

  const save = (withOrder = false) => {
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
      if (withOrder && onSavedWithOrder) onSavedWithOrder({ id: r.id, name: v.name.trim(), phone: v.phone.trim() || null })
      else onSaved(r.id)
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
          <Button variant={onSavedWithOrder ? 'secondary' : 'brand'} loading={busy} onClick={() => save()}>
            {customer ? 'حفظ التعديلات' : 'حفظ العميل'}
          </Button>
          {onSavedWithOrder && (
            <Button variant="brand" icon={<Scissors className="size-4" />} loading={busy} onClick={() => save(true)}>
              {customer ? 'حفظ وعمل طلب تفصيل' : 'حفظ العميل وعمل طلب تفصيل'}
            </Button>
          )}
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
