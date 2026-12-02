import { useMemo, useState } from 'react'
import { Archive, ArchiveRestore, ClipboardCheck, Globe, Pencil, Plus, Search, ShoppingCart, Trash2, Undo2 } from 'lucide-react'
import type { Fabric, Lookup, Paged, Purchase, StockMovement } from '@shared/types'
import { formatEGP, formatMeters, lineAmount, parseEGP, parseMeters, toInputEGP, toInputMeters } from '@shared/money'
import { today } from '@shared/dates'
import { api, notifyChanged, useAsync, useDebounced } from '../lib/api'
import { MOVEMENT_LABEL } from '../lib/labels'
import { Badge, Button, Card, Empty, ErrorBox, Field, Input, Loading, Meters, Modal, Money, Notice, NumInput, PageHeader, Pagination, Select, Tabs, Textarea, useAction, useUi } from '../components/ui'
import { FabricPicker } from '../components/FabricPicker'

export function Inventory() {
  const [tab, setTab] = useState<'fabrics' | 'purchases' | 'movements'>('fabrics')
  const [showNew, setShowNew] = useState(false)
  const [showPurchase, setShowPurchase] = useState(false)
  return (
    <>
      <PageHeader
        title="مخزن الأقمشة"
        subtitle="الأصناف والأرصدة والمشتريات — كل حركة مسجلة في دفتر المخزون"
        actions={
          <>
            <Button icon={<ShoppingCart className="size-4" />} onClick={() => setShowPurchase(true)}>
              تسجيل شراء قماش
            </Button>
            <Button variant="primary" icon={<Plus className="size-4" />} onClick={() => setShowNew(true)}>
              صنف جديد
            </Button>
          </>
        }
      />
      <div className="mb-4">
        <Tabs
          value={tab}
          onChange={setTab}
          items={[
            { value: 'fabrics', label: 'الأصناف' },
            { value: 'purchases', label: 'فواتير الشراء' },
            { value: 'movements', label: 'حركات المخزون' }
          ]}
        />
      </div>
      {tab === 'fabrics' && <FabricsTab />}
      {tab === 'purchases' && <PurchasesTab />}
      {tab === 'movements' && <MovementsTab fabricId={null} />}
      {showNew && <FabricForm onClose={() => setShowNew(false)} />}
      {showPurchase && <PurchaseForm onClose={() => setShowPurchase(false)} />}
    </>
  )
}

// ---------------------------------------------------------------- fabrics list
function FabricsTab() {
  const [search, setSearch] = useState('')
  const [typeId, setTypeId] = useState('')
  const [archived, setArchived] = useState(false)
  const [open, setOpen] = useState<number | null>(null)
  const q = useDebounced(search)
  const types = useAsync(() => api<Lookup[]>('types.list'), [])
  const list = useAsync(() => api<Fabric[]>('fabrics.list', { search: q || null, typeId: typeId ? Number(typeId) : null, includeArchived: archived }), [q, typeId, archived])
  const rows = list.data ?? []
  const [picked, setPicked] = useState<Set<number>>(new Set())
  // only rows still visible count (search/filter may hide some picked rows)
  const pickedRows = rows.filter((f) => picked.has(f.id))
  const sumRows = pickedRows.length ? pickedRows : rows
  const allPicked = rows.length > 0 && pickedRows.length === rows.length
  const toggle = (id: number) =>
    setPicked((p) => {
      const n = new Set(p)
      if (n.has(id)) n.delete(id)
      else n.add(id)
      return n
    })
  const totals = useMemo(() => sumRows.reduce((a, f) => ({ qty: a.qty + f.stock_qty, value: a.value + f.stock_value, reserved: a.reserved + f.reserved_qty }), { qty: 0, value: 0, reserved: 0 }), [sumRows])

  return (
    <Card pad={false}>
      <div className="flex flex-wrap items-center gap-2 border-b border-ink-100 p-3">
        <div className="relative w-72">
          <Search className="absolute right-3 top-3 size-4 text-ink-300" />
          <Input className="pr-9" placeholder="بحث بالاسم أو الكود أو المورد" value={search} onChange={(e) => setSearch(e.target.value)} />
        </div>
        <Select className="w-44" value={typeId} onChange={(e) => setTypeId(e.target.value)}>
          <option value="">كل الأنواع</option>
          {types.data?.map((t) => (
            <option key={t.id} value={t.id}>
              {t.name}
            </option>
          ))}
        </Select>
        <label className="flex items-center gap-2 text-sm text-ink-500">
          <input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} /> إظهار المؤرشف
        </label>
      </div>
      {list.error && <ErrorBox>{list.error}</ErrorBox>}
      {list.loading && !list.data ? (
        <Loading />
      ) : rows.length === 0 ? (
        <Empty>لا توجد أصناف — أضف أول صنف قماش</Empty>
      ) : (
        <div className="overflow-x-auto">
          <table className="tbl">
            <thead>
              <tr>
                <th className="w-10">
                  <input
                    type="checkbox"
                    className="size-4 cursor-pointer align-middle"
                    title="تحديد الكل"
                    checked={allPicked}
                    ref={(el) => {
                      if (el) el.indeterminate = pickedRows.length > 0 && !allPicked
                    }}
                    onChange={() => setPicked(allPicked ? new Set() : new Set(rows.map((f) => f.id)))}
                  />
                </th>
                <th>الكود</th>
                <th>اسم القماش</th>
                <th>المورد</th>
                <th>الرصيد</th>
                <th>المتاح للبيع</th>
                <th>متوسط تكلفة المتر</th>
                <th>سعر البيع/م</th>
                <th>قيمة المخزون</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((f) => (
                <tr key={f.id} className={picked.has(f.id) ? 'clickable bg-sky-50' : 'clickable'} onClick={() => setOpen(f.id)}>
                  <td onClick={(e) => (e.stopPropagation(), toggle(f.id))} className="cursor-pointer">
                    <input type="checkbox" className="size-4 cursor-pointer align-middle" checked={picked.has(f.id)} onChange={() => undefined} />
                  </td>
                  <td className="num font-semibold text-ink-500">{f.sku}</td>
                  <td className="font-semibold">{f.name}</td>
                  <td className="text-ink-500">{f.supplier_name ?? '—'}</td>
                  <td>
                    <Meters v={f.stock_qty} />
                  </td>
                  <td>
                    <Meters v={f.available_qty} className={f.available_qty <= 0 ? 'font-bold text-red-600' : f.is_low ? 'font-bold text-amber-600' : 'font-bold'} />
                  </td>
                  <td>
                    <Money v={f.avg_cost} />
                  </td>
                  <td>{f.default_sell_price != null ? <Money v={f.default_sell_price} /> : '—'}</td>
                  <td>
                    <Money v={f.stock_value} />
                  </td>
                  <td>
                    <span className="flex flex-wrap gap-1">
                      {f.is_archived ? <Badge>مؤرشف</Badge> : f.is_low ? <Badge tone="amber">منخفض</Badge> : null}
                      {f.show_on_website && !f.is_archived && <Badge tone="blue">على الموقع</Badge>}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td colSpan={4}>
                  {pickedRows.length ? (
                    <span className="flex items-center gap-3">
                      <span className="text-navy-700">
                        إجمالي المحدد ({pickedRows.length} من {rows.length} صنف)
                      </span>
                      <button type="button" className="text-xs font-normal text-ink-400 underline hover:text-ink-600" onClick={() => setPicked(new Set())}>
                        إلغاء التحديد
                      </button>
                    </span>
                  ) : (
                    <>الإجمالي ({rows.length} صنف)</>
                  )}
                </td>
                <td>
                  <Meters v={totals.qty} />
                </td>
                <td colSpan={3}></td>
                <td>
                  <Money v={totals.value} />
                </td>
                <td></td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
      {open && <FabricDetail id={open} onClose={() => setOpen(null)} />}
    </Card>
  )
}

// ---------------------------------------------------------------- add / edit fabric
function FabricForm({ fabric, onClose }: { fabric?: Fabric; onClose: () => void }) {
  const types = useAsync(() => api<Lookup[]>('types.list'), [])
  const suppliers = useAsync(() => api<Lookup[]>('suppliers.list'), [])
  const [f, setF] = useState({
    sku: fabric?.sku ?? '',
    name: fabric?.name ?? '',
    typeName: fabric?.type_name ?? '',
    supplierId: fabric?.supplier_id ? String(fabric.supplier_id) : '',
    purchaseCost: toInputEGP(fabric?.last_purchase_cost),
    sellPrice: toInputEGP(fabric?.default_sell_price),
    initialQty: '',
    stockQty: toInputMeters(fabric?.stock_qty),
    stockReason: '',
    lowStockQty: toInputMeters(fabric?.low_stock_qty),
    notes: fabric?.notes ?? '',
    date: today()
  })
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value })
  const { busy, run } = useAction()
  const initialValue = (() => {
    try {
      return f.initialQty && f.purchaseCost ? lineAmount(parseMeters(f.initialQty), parseEGP(f.purchaseCost)) : 0
    } catch {
      return 0
    }
  })()

  const qtyChanged = (() => {
    if (!fabric) return false
    try {
      return parseMeters(f.stockQty || '0') !== fabric.stock_qty
    } catch {
      return false
    }
  })()

  const save = () =>
    run(async () => {
      const typeId = types.data?.find((t) => t.name === f.typeName.trim())?.id ?? null
      const common = {
        sku: f.sku,
        name: f.name,
        typeId,
        typeName: typeId ? null : f.typeName.trim() || null,
        supplierId: f.supplierId ? Number(f.supplierId) : null,
        purchaseCost: f.purchaseCost ? parseEGP(f.purchaseCost, 'سعر الشراء') : 0,
        sellPrice: f.sellPrice ? parseEGP(f.sellPrice, 'سعر البيع') : null,
        lowStockQty: f.lowStockQty ? parseMeters(f.lowStockQty, 'حد الطلب') : null,
        notes: f.notes || null
      }
      if (fabric)
        await api('fabrics.update', {
          ...common,
          id: fabric.id,
          stockQty: qtyChanged ? parseMeters(f.stockQty || '0', 'الكمية في المخزن') : null,
          stockReason: f.stockReason || null,
          date: today()
        })
      else await api('fabrics.create', { ...common, initialQty: f.initialQty ? parseMeters(f.initialQty, 'الكمية الافتتاحية') : 0, date: f.date })
      notifyChanged()
      onClose()
    }, fabric ? 'تم حفظ التعديلات' : 'تمت إضافة الصنف')

  return (
    <Modal
      open
      onClose={onClose}
      title={fabric ? `تعديل ${fabric.name}` : 'إضافة صنف قماش'}
      footer={
        <>
          <Button onClick={onClose}>إلغاء</Button>
          <Button variant="primary" loading={busy} onClick={save}>
            حفظ
          </Button>
        </>
      }
    >
      <div className="grid grid-cols-2 gap-4">
        <Field label="كود الصنف (SKU) *">
          <Input dir="ltr" value={f.sku} onChange={set('sku')} autoFocus placeholder="WOOL-001" />
        </Field>
        <Field label="اسم القماش *">
          <Input value={f.name} onChange={set('name')} placeholder="صوف إنجليزي كحلي" />
        </Field>
        <Field label="نوع القماش" hint="اختر نوعاً موجوداً أو اكتب نوعاً جديداً">
          <Input list="fabric-types" value={f.typeName} onChange={set('typeName')} placeholder="صوف / كتان / قطن..." />
          <datalist id="fabric-types">{types.data?.map((t) => <option key={t.id} value={t.name} />)}</datalist>
        </Field>
        <Field label="المورد">
          <Select value={f.supplierId} onChange={set('supplierId')}>
            <option value="">— بدون —</option>
            {suppliers.data?.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field
          label="سعر شراء المتر"
          hint={!fabric || fabric.can_delete ? 'تكلفة الرصيد الافتتاحي' : 'سعر مرجعي — تكلفة المخزون تتحدد من فواتير الشراء، ولا تتغير العمليات السابقة'}
        >
          <NumInput suffix="ج.م" value={f.purchaseCost} onChange={set('purchaseCost')} />
        </Field>
        <Field label="سعر البيع الافتراضي للمتر" hint="اختياري — يمكن تغييره عند كل بيع">
          <NumInput suffix="ج.م" value={f.sellPrice} onChange={set('sellPrice')} />
        </Field>
        {!fabric && (
          <>
            <Field label="الكمية الافتتاحية" hint={initialValue ? `قيمة الرصيد: ${formatEGP(initialValue)}` : 'الرصيد الموجود حالياً في المحل'}>
              <NumInput suffix="متر" value={f.initialQty} onChange={set('initialQty')} />
            </Field>
            <Field label="تاريخ الرصيد الافتتاحي">
              <Input type="date" value={f.date} onChange={set('date')} />
            </Field>
          </>
        )}
        {fabric && (
          <>
            <Field
              label="الكمية في المخزن"
              hint={
                !qtyChanged
                  ? fabric.reserved_qty
                    ? `منها ${formatMeters(fabric.reserved_qty)} محجوزة للتفصيل`
                    : 'عدّلها لتصحيح عدد الأمتار'
                  : fabric.can_delete
                    ? 'تصحيح للرصيد الافتتاحي — لا يؤثر على الأرباح'
                    : 'الفرق يُسجل كتسوية جرد ويظهر في التقارير'
              }
            >
              <NumInput suffix="متر" value={f.stockQty} onChange={set('stockQty')} />
            </Field>
            {qtyChanged && !fabric.can_delete ? (
              <Field label="سبب تعديل الكمية">
                <Input value={f.stockReason} onChange={set('stockReason')} placeholder="جرد / تالف / خطأ قياس" />
              </Field>
            ) : (
              <div />
            )}
          </>
        )}
        <Field label="حد الطلب (تنبيه نقص المخزون)">
          <NumInput suffix="متر" value={f.lowStockQty} onChange={set('lowStockQty')} />
        </Field>
        <Field label="ملاحظات" className="col-span-2">
          <Textarea value={f.notes} onChange={set('notes')} />
        </Field>
      </div>
    </Modal>
  )
}

// ---------------------------------------------------------------- fabric detail
function FabricDetail({ id, onClose }: { id: number; onClose: () => void }) {
  const { data: f, error } = useAsync(() => api<Fabric>('fabrics.get', id), [id])
  const [edit, setEdit] = useState(false)
  const [buy, setBuy] = useState(false)
  const [count, setCount] = useState(false)
  const { confirm } = useUi()
  const { run } = useAction()
  if (error) return null
  if (!f) return null
  return (
    <Modal open onClose={onClose} title={`${f.name} — ${f.sku}`} width="max-w-5xl">
      <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-5">
        <Mini label="الرصيد" value={formatMeters(f.stock_qty)} />
        <Mini label="المتاح للبيع" value={formatMeters(f.available_qty)} />
        <Mini label="متوسط تكلفة المتر" value={formatEGP(f.avg_cost)} />
        <Mini label="آخر سعر شراء" value={formatEGP(f.last_purchase_cost)} />
        <Mini label="قيمة المخزون" value={formatEGP(f.stock_value)} />
      </div>
      <div className="mb-4 flex flex-wrap gap-2">
        <Button size="sm" icon={<Pencil className="size-4" />} onClick={() => setEdit(true)}>
          تعديل البيانات
        </Button>
        <Button size="sm" icon={<ShoppingCart className="size-4" />} onClick={() => setBuy(true)} disabled={f.is_archived}>
          شراء كمية
        </Button>
        <Button size="sm" icon={<ClipboardCheck className="size-4" />} onClick={() => setCount(true)} disabled={f.is_archived}>
          تسوية جرد
        </Button>
        {!f.is_archived && (
          <Button
            size="sm"
            variant={f.show_on_website ? 'secondary' : 'primary'}
            icon={<Globe className="size-4" />}
            onClick={async () => {
              const show = !f.show_on_website
              if (
                await confirm({
                  title: show ? 'إظهار القماش على الموقع' : 'إخفاء القماش من الموقع',
                  body: show
                    ? 'القماش هيظهر على الموقع بسعر البيع والمتاح من هنا. لو أقل من ١٠ متر هيظهر الباقي، ولو خلص هيظهر "نفد". الصور والوصف بتتعدل من لوحة الموقع.'
                    : 'القماش هيختفي من الموقع، والعملاء مش هيقدروا يطلبوه.',
                  confirmText: show ? 'إظهار' : 'إخفاء'
                })
              )
                run(async () => (await api('fabrics.website', { id, show }), notifyChanged()), show ? 'القماش هيظهر على الموقع' : 'القماش اتخفى من الموقع')
            }}
          >
            {f.show_on_website ? 'إخفاء من الموقع' : 'يظهر على الموقع'}
          </Button>
        )}
        {f.is_archived ? (
          <Button size="sm" icon={<ArchiveRestore className="size-4" />} onClick={() => run(async () => (await api('fabrics.archive', { id, archived: false }), notifyChanged()), 'تم إلغاء الأرشفة')}>
            إلغاء الأرشفة
          </Button>
        ) : !f.can_delete ? (
          <Button
            size="sm"
            variant="danger"
            icon={<Archive className="size-4" />}
            onClick={async () => {
              if (await confirm({ title: 'أرشفة الصنف', body: 'سيختفي الصنف من شاشات البيع، وتبقى كل عملياته السابقة محفوظة في التقارير.', confirmText: 'أرشفة', danger: true }))
                run(async () => (await api('fabrics.archive', { id, archived: true }), notifyChanged()), 'تمت الأرشفة')
            }}
          >
            أرشفة
          </Button>
        ) : (
          <Button
            size="sm"
            variant="danger"
            icon={<Trash2 className="size-4" />}
            onClick={async () => {
              if (
                await confirm({
                  title: 'حذف الصنف',
                  body: f.stock_qty
                    ? `حذف "${f.name}" نهائياً مع رصيده الافتتاحي (${formatMeters(f.stock_qty)})؟ لا يمكن التراجع.`
                    : `حذف "${f.name}" نهائياً؟ لا يمكن التراجع.`,
                  confirmText: 'حذف',
                  danger: true
                })
              )
                run(async () => {
                  await api('fabrics.remove', id)
                  notifyChanged()
                  onClose()
                }, 'تم الحذف')
            }}
          >
            حذف الصنف
          </Button>
        )}
      </div>
      {!f.is_archived && !f.can_delete && (
        <p className="-mt-2 mb-3 text-xs text-ink-400">الصنف مرتبط بعمليات بيع أو شراء أو تفصيل، لذلك لا يُحذف — يمكن أرشفته ليختفي من شاشات البيع.</p>
      )}
      {f.notes && <p className="mb-3 text-sm text-ink-500">ملاحظات: {f.notes}</p>}
      <h4 className="mb-2 font-bold">دفتر حركات الصنف</h4>
      <div className="rounded-lg border border-ink-200">
        <MovementsTab fabricId={id} embedded />
      </div>
      {edit && <FabricForm fabric={f} onClose={() => setEdit(false)} />}
      {buy && <PurchaseForm presetFabric={f.id} onClose={() => setBuy(false)} />}
      {count && <CountForm fabric={f} onClose={() => setCount(false)} />}
    </Modal>
  )
}

function Mini({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg bg-ink-50 p-3">
      <div className="text-xs text-ink-500">{label}</div>
      <div className="num mt-1 text-right font-bold">{value}</div>
    </div>
  )
}

function CountForm({ fabric, onClose }: { fabric: Fabric; onClose: () => void }) {
  const [counted, setCounted] = useState(toInputMeters(fabric.stock_qty))
  const [reason, setReason] = useState('')
  const [date, setDate] = useState(today())
  const { busy, run } = useAction()
  let diff = 0
  try {
    diff = parseMeters(counted) - fabric.stock_qty
  } catch {
    /* typing */
  }
  return (
    <Modal
      open
      onClose={onClose}
      title={`تسوية جرد — ${fabric.name}`}
      width="max-w-lg"
      footer={
        <>
          <Button onClick={onClose}>إلغاء</Button>
          <Button
            variant="primary"
            loading={busy}
            onClick={() =>
              run(async () => {
                await api('fabrics.adjust', { fabricId: fabric.id, countedQty: parseMeters(counted, 'الكمية المعدودة'), date, reason })
                notifyChanged()
                onClose()
              }, 'تم تسجيل التسوية')
            }
          >
            تسجيل التسوية
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        <Notice tone="warn">استخدم التسوية فقط لتصحيح فرق الجرد الفعلي (تالف، فقد، خطأ قياس). الفرق يظهر في التقارير كبند مستقل "تسويات الجرد".</Notice>
        <div className="grid grid-cols-2 gap-4">
          <Field label="الرصيد في النظام">
            <Input disabled value={formatMeters(fabric.stock_qty)} />
          </Field>
          <Field label="الكمية المعدودة فعلياً" hint={diff ? `الفرق: ${diff > 0 ? '+' : ''}${formatMeters(diff)}` : undefined}>
            <NumInput suffix="متر" value={counted} onChange={(e) => setCounted(e.target.value)} autoFocus />
          </Field>
          <Field label="التاريخ">
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </Field>
          <Field label="السبب *">
            <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="جرد آخر الشهر" />
          </Field>
        </div>
      </div>
    </Modal>
  )
}

// ---------------------------------------------------------------- purchases
type PLine = { key: number; fabricId: number | null; qty: string; cost: string }

export function PurchaseForm({ onClose, presetFabric }: { onClose: () => void; presetFabric?: number }) {
  const fabrics = useAsync(() => api<Fabric[]>('fabrics.list', {}), [])
  const suppliers = useAsync(() => api<Lookup[]>('suppliers.list'), [])
  const [supplierId, setSupplierId] = useState('')
  const [date, setDate] = useState(today())
  const [notes, setNotes] = useState('')
  const [lines, setLines] = useState<PLine[]>([{ key: 1, fabricId: presetFabric ?? null, qty: '', cost: '' }])
  const { busy, run } = useAction()
  const upd = (key: number, patch: Partial<PLine>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)))
  const lineTotal = (l: PLine) => {
    try {
      return lineAmount(parseMeters(l.qty), parseEGP(l.cost))
    } catch {
      return 0
    }
  }
  const total = lines.reduce((a, l) => a + lineTotal(l), 0)

  return (
    <Modal
      open
      onClose={onClose}
      title="تسجيل فاتورة شراء قماش"
      width="max-w-4xl"
      footer={
        <>
          <span className="ml-auto text-sm text-ink-500">
            الإجمالي: <b className="num text-ink-900">{formatEGP(total)}</b>
          </span>
          <Button onClick={onClose}>إلغاء</Button>
          <Button
            variant="primary"
            loading={busy}
            onClick={() =>
              run(async () => {
                await api('purchases.create', {
                  supplierId: supplierId ? Number(supplierId) : null,
                  date,
                  notes: notes || null,
                  lines: lines.map((l, i) => {
                    if (!l.fabricId) throw new Error(`اختر القماش في السطر ${i + 1}`)
                    return { fabricId: l.fabricId, qty: parseMeters(l.qty, `الكمية (سطر ${i + 1})`), unitCost: parseEGP(l.cost, `سعر المتر (سطر ${i + 1})`) }
                  })
                })
                notifyChanged()
                onClose()
              }, 'تم تسجيل الشراء وإضافة الكمية للمخزون')
            }
          >
            حفظ الفاتورة
          </Button>
        </>
      }
    >
      <Notice>مشتريات القماش تضاف للمخزون بتكلفتها ولا تُسجل كمصروف. التكلفة تدخل في حساب الربح فقط عند بيع القماش أو استخدامه في التفصيل.</Notice>
      <div className="mt-4 grid grid-cols-3 gap-4">
        <Field label="المورد">
          <Select value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
            <option value="">— بدون —</option>
            {suppliers.data?.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="التاريخ">
          <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Field label="ملاحظات">
          <Input value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
      </div>
      <table className="tbl mt-4">
        <thead>
          <tr>
            <th className="w-[45%]">القماش</th>
            <th>الكمية (متر)</th>
            <th>سعر شراء المتر</th>
            <th>الإجمالي</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {lines.map((l) => (
            <tr key={l.key}>
              <td>
                <FabricPicker
                  fabrics={fabrics.data ?? []}
                  value={l.fabricId}
                  onChange={(f) => upd(l.key, { fabricId: f?.id ?? null, cost: l.cost || toInputEGP(f?.last_purchase_cost) })}
                />
              </td>
              <td>
                <NumInput value={l.qty} onChange={(e) => upd(l.key, { qty: e.target.value })} />
              </td>
              <td>
                <NumInput suffix="ج.م" value={l.cost} onChange={(e) => upd(l.key, { cost: e.target.value })} />
              </td>
              <td>
                <Money v={lineTotal(l)} />
              </td>
              <td>
                {lines.length > 1 && (
                  <Button size="sm" variant="ghost" onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))} icon={<Trash2 className="size-4" />} />
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <Button size="sm" variant="ghost" className="mt-2" icon={<Plus className="size-4" />} onClick={() => setLines((ls) => [...ls, { key: Date.now(), fabricId: null, qty: '', cost: '' }])}>
        إضافة صنف
      </Button>
    </Modal>
  )
}

function PurchasesTab() {
  const [page, setPage] = useState(1)
  const [from, setFrom] = useState('')
  const [to, setTo] = useState('')
  const [open, setOpen] = useState<number | null>(null)
  const list = useAsync(() => api<Paged<Purchase>>('purchases.list', { page, pageSize: 50, from: from || null, to: to || null }), [page, from, to])
  return (
    <Card pad={false}>
      <div className="flex items-center gap-2 border-b border-ink-100 p-3">
        <span className="text-sm text-ink-500">من</span>
        <Input type="date" className="w-44" value={from} onChange={(e) => (setFrom(e.target.value), setPage(1))} />
        <span className="text-sm text-ink-500">إلى</span>
        <Input type="date" className="w-44" value={to} onChange={(e) => (setTo(e.target.value), setPage(1))} />
      </div>
      {list.loading && !list.data ? (
        <Loading />
      ) : !list.data?.rows.length ? (
        <Empty>لا توجد فواتير شراء</Empty>
      ) : (
        <>
          <table className="tbl">
            <thead>
              <tr>
                <th>رقم الفاتورة</th>
                <th>التاريخ</th>
                <th>المورد</th>
                <th>الكمية</th>
                <th>الإجمالي</th>
                <th>الحالة</th>
              </tr>
            </thead>
            <tbody>
              {list.data.rows.map((p) => (
                <tr key={p.id} className="clickable" onClick={() => setOpen(p.id)}>
                  <td className="num font-semibold">{p.purchase_no}</td>
                  <td className="num">{p.business_date}</td>
                  <td>{p.supplier_name ?? '—'}</td>
                  <td>
                    <Meters v={p.total_qty} />
                  </td>
                  <td>
                    <Money v={p.total} />
                  </td>
                  <td>{p.reversal_of_id ? <Badge tone="amber">قيد إلغاء</Badge> : p.reversed_by_id ? <Badge tone="red">ملغاة</Badge> : <Badge tone="green">مسجلة</Badge>}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <Pagination page={page} pageSize={50} total={list.data.total} onPage={setPage} />
        </>
      )}
      {open && <PurchaseDetail id={open} onClose={() => setOpen(null)} />}
    </Card>
  )
}

function PurchaseDetail({ id, onClose }: { id: number; onClose: () => void }) {
  const { data: p } = useAsync(() => api<Purchase>('purchases.get', id), [id])
  const [reason, setReason] = useState('')
  const { confirm } = useUi()
  const { busy, run } = useAction()
  if (!p) return null
  return (
    <Modal open onClose={onClose} title={`فاتورة شراء ${p.purchase_no}`} width="max-w-3xl">
      <div className="mb-3 grid grid-cols-3 gap-3 text-sm">
        <div>التاريخ: <b className="num">{p.business_date}</b></div>
        <div>المورد: <b>{p.supplier_name ?? '—'}</b></div>
        <div>الإجمالي: <b className="num">{formatEGP(p.total)}</b></div>
      </div>
      {p.reversal_reason && <Notice tone="warn">سبب الإلغاء: {p.reversal_reason}</Notice>}
      <table className="tbl mt-3">
        <thead>
          <tr>
            <th>القماش</th>
            <th>الكمية</th>
            <th>سعر المتر</th>
            <th>الإجمالي</th>
          </tr>
        </thead>
        <tbody>
          {p.lines?.map((l) => (
            <tr key={l.id}>
              <td>
                {l.fabric_name} <span className="text-xs text-ink-400">{l.sku}</span>
              </td>
              <td><Meters v={l.qty} /></td>
              <td><Money v={l.unit_cost} /></td>
              <td><Money v={l.line_total} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      {!p.reversal_of_id && !p.reversed_by_id && (
        <div className="mt-4 flex items-end gap-2 rounded-lg border border-ink-200 p-3">
          <Field label="إلغاء الفاتورة (مرتجع للمورد) — السبب" className="flex-1">
            <Input value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
          <Button
            variant="danger"
            loading={busy}
            icon={<Undo2 className="size-4" />}
            onClick={async () => {
              if (await confirm({ title: 'إلغاء فاتورة الشراء', body: 'سيتم خصم نفس الكميات من المخزون بتكلفتها الأصلية بقيد إلغاء بتاريخ اليوم. الفاتورة الأصلية تبقى في السجل.', confirmText: 'إلغاء الفاتورة', danger: true }))
                run(async () => {
                  await api('purchases.reverse', { id, date: today(), reason })
                  notifyChanged()
                  onClose()
                }, 'تم إلغاء الفاتورة')
            }}
          >
            إلغاء الفاتورة
          </Button>
        </div>
      )}
    </Modal>
  )
}

// ---------------------------------------------------------------- movements
function MovementsTab({ fabricId, embedded }: { fabricId: number | null; embedded?: boolean }) {
  const [page, setPage] = useState(1)
  const list = useAsync(() => api<Paged<StockMovement>>('fabrics.movements', { fabricId, filter: { page, pageSize: embedded ? 15 : 50 } }), [fabricId, page])
  const body = list.loading && !list.data ? (
    <Loading />
  ) : !list.data?.rows.length ? (
    <Empty>لا توجد حركات</Empty>
  ) : (
    <>
      <table className="tbl">
        <thead>
          <tr>
            <th>التاريخ</th>
            {!fabricId && <th>القماش</th>}
            <th>الحركة</th>
            <th>المستند</th>
            <th>الكمية</th>
            <th>القيمة</th>
            <th>الرصيد بعد</th>
            <th>قيمة الرصيد</th>
          </tr>
        </thead>
        <tbody>
          {list.data.rows.map((m) => (
            <tr key={m.id}>
              <td className="num">{m.business_date}</td>
              {!fabricId && <td>{m.fabric_name}</td>}
              <td>
                {MOVEMENT_LABEL[m.kind] ?? m.kind}
                {m.note && <div className="text-xs text-ink-400">{m.note}</div>}
              </td>
              <td className="num text-ink-500">{m.ref_no ?? '—'}</td>
              <td className={m.qty_delta > 0 ? 'text-emerald-700' : 'text-red-600'}>
                <span className="num">{m.qty_delta > 0 ? '+' : ''}{formatMeters(m.qty_delta)}</span>
              </td>
              <td><Money v={m.value_delta} /></td>
              <td><Meters v={m.qty_after} /></td>
              <td><Money v={m.value_after} /></td>
            </tr>
          ))}
        </tbody>
      </table>
      <Pagination page={page} pageSize={embedded ? 15 : 50} total={list.data.total} onPage={setPage} />
    </>
  )
  return embedded ? body : <Card pad={false}>{body}</Card>
}
