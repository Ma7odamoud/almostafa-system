import { useState } from 'react'
import { Plus, Search, Undo2 } from 'lucide-react'
import type { Expense, Lookup, Paged } from '@shared/types'
import { formatEGP, parseEGP } from '@shared/money'
import { periodRange, today } from '@shared/dates'
import { api, notifyChanged, useAsync, useDebounced } from '../lib/api'
import { Badge, Button, Card, Empty, Field, Input, Loading, Modal, Money, Notice, NumInput, PageHeader, Pagination, Select, Stat, useAction, useUi } from '../components/ui'

export function Expenses() {
  const t = today()
  const totals = useAsync(
    () =>
      api<Record<string, number>>('expenses.totals', {
        day: { from: t, to: t },
        week: periodRange('week', t),
        month: periodRange('month', t),
        year: periodRange('year', t)
      }),
    [t]
  )
  return (
    <>
      <PageHeader title="المصروفات" subtitle="المصروفات التشغيلية فقط — مشتريات القماش تُسجل من المخزن، وحق الترزي يُسجل على طلب التفصيل" />
      <div className="mb-5 grid grid-cols-2 gap-4 xl:grid-cols-4">
        <Stat label="مصروفات اليوم" value={formatEGP(totals.data?.day ?? 0)} tone="bad" />
        <Stat label="مصروفات الأسبوع" value={formatEGP(totals.data?.week ?? 0)} />
        <Stat label="مصروفات الشهر" value={formatEGP(totals.data?.month ?? 0)} />
        <Stat label="مصروفات السنة" value={formatEGP(totals.data?.year ?? 0)} />
      </div>
      <QuickExpense />
      <ExpenseList />
    </>
  )
}

function QuickExpense() {
  const cats = useAsync(() => api<Lookup[]>('categories.list'), [])
  const [categoryId, setCategoryId] = useState('')
  const [name, setName] = useState('')
  const [amount, setAmount] = useState('')
  const [date, setDate] = useState(today())
  const [notes, setNotes] = useState('')
  const [newCat, setNewCat] = useState(false)
  const { busy, run } = useAction()
  const save = () =>
    run(async () => {
      if (!categoryId) throw new Error('اختر بند المصروف')
      await api('expenses.create', { categoryId: Number(categoryId), name: name || cats.data?.find((c) => c.id === Number(categoryId))?.name, amount: parseEGP(amount, 'المبلغ'), date, notes: notes || null })
      notifyChanged()
      setName('')
      setAmount('')
      setNotes('')
    }, 'تم تسجيل المصروف')
  return (
    <Card title="تسجيل مصروف" className="mb-5">
      <div className="grid grid-cols-2 items-end gap-3 lg:grid-cols-6">
        <Field label="البند *">
          <div className="flex gap-1">
            <Select value={categoryId} onChange={(e) => setCategoryId(e.target.value)}>
              <option value="">— اختر —</option>
              {cats.data?.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </Select>
            <Button variant="ghost" icon={<Plus className="size-4" />} onClick={() => setNewCat(true)} title="بند جديد" />
          </div>
        </Field>
        <Field label="البيان">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="إيجار شهر نوفمبر" />
        </Field>
        <Field label="المبلغ *">
          <NumInput suffix="ج.م" value={amount} onChange={(e) => setAmount(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && save()} />
        </Field>
        <Field label="التاريخ">
          <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Field label="ملاحظات">
          <Input value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
        <Button variant="primary" loading={busy} onClick={save}>
          حفظ المصروف
        </Button>
      </div>
      {newCat && (
        <NewCategory
          onClose={(id) => {
            setNewCat(false)
            if (id) {
              cats.reload()
              setCategoryId(String(id))
            }
          }}
        />
      )}
    </Card>
  )
}

function NewCategory({ onClose }: { onClose: (id?: number) => void }) {
  const [name, setName] = useState('')
  const { busy, run } = useAction()
  return (
    <Modal
      open
      onClose={() => onClose()}
      title="بند مصروف جديد"
      width="max-w-md"
      footer={
        <>
          <Button onClick={() => onClose()}>إلغاء</Button>
          <Button variant="primary" loading={busy} onClick={() => run(async () => onClose((await api<Lookup>('categories.save', { name })).id), 'تمت الإضافة')}>
            إضافة
          </Button>
        </>
      }
    >
      <Field label="اسم البند">
        <Input value={name} onChange={(e) => setName(e.target.value)} autoFocus />
      </Field>
    </Modal>
  )
}

function ExpenseList() {
  const cats = useAsync(() => api<Lookup[]>('categories.list', true), [])
  const [page, setPage] = useState(1)
  const [from, setFrom] = useState(periodRange('month', today()).from)
  const [to, setTo] = useState(today())
  const [cat, setCat] = useState('')
  const [search, setSearch] = useState('')
  const [rev, setRev] = useState<Expense | null>(null)
  const q = useDebounced(search)
  const list = useAsync(
    () => api<Paged<Expense> & { totalAmount: number }>('expenses.list', { page, pageSize: 50, from: from || null, to: to || null, categoryId: cat ? Number(cat) : null, search: q || null }),
    [page, from, to, cat, q]
  )
  return (
    <Card title="سجل المصروفات" pad={false} actions={list.data && <span className="text-sm text-ink-500">الإجمالي: <b className="num text-ink-900">{formatEGP(list.data.totalAmount)}</b></span>}>
      <div className="flex flex-wrap items-center gap-2 border-b border-ink-100 p-3">
        <span className="text-sm text-ink-500">من</span>
        <Input type="date" className="w-40" value={from} onChange={(e) => (setFrom(e.target.value), setPage(1))} />
        <span className="text-sm text-ink-500">إلى</span>
        <Input type="date" className="w-40" value={to} onChange={(e) => (setTo(e.target.value), setPage(1))} />
        <Select className="w-44" value={cat} onChange={(e) => (setCat(e.target.value), setPage(1))}>
          <option value="">كل البنود</option>
          {cats.data?.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </Select>
        <div className="relative w-56">
          <Search className="absolute right-3 top-3 size-4 text-ink-300" />
          <Input className="pr-9" placeholder="بحث" value={search} onChange={(e) => (setSearch(e.target.value), setPage(1))} />
        </div>
      </div>
      {list.loading && !list.data ? (
        <Loading />
      ) : !list.data?.rows.length ? (
        <Empty>لا توجد مصروفات في هذه الفترة</Empty>
      ) : (
        <>
          <table className="tbl">
            <thead>
              <tr>
                <th>الرقم</th>
                <th>التاريخ</th>
                <th>البند</th>
                <th>البيان</th>
                <th>المبلغ</th>
                <th>ملاحظات</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {list.data.rows.map((e) => (
                <tr key={e.id}>
                  <td className="num text-ink-500">{e.expense_no}</td>
                  <td className="num">{e.business_date}</td>
                  <td><Badge>{e.category_name}</Badge></td>
                  <td>{e.name}</td>
                  <td><Money v={e.amount} className="font-semibold" /></td>
                  <td className="max-w-[220px] truncate text-ink-500">{e.reversal_reason ? `سبب الإلغاء: ${e.reversal_reason}` : e.notes}</td>
                  <td>
                    {e.reversal_of_id ? (
                      <Badge tone="amber">قيد إلغاء</Badge>
                    ) : e.reversed_by_id ? (
                      <Badge tone="red">ملغي</Badge>
                    ) : (
                      <Button size="sm" variant="ghost" icon={<Undo2 className="size-4" />} onClick={() => setRev(e)}>
                        إلغاء
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <Pagination page={page} pageSize={50} total={list.data.total} onPage={setPage} />
        </>
      )}
      {rev && <ReverseExpense expense={rev} onClose={() => setRev(null)} />}
    </Card>
  )
}

function ReverseExpense({ expense, onClose }: { expense: Expense; onClose: () => void }) {
  const [reason, setReason] = useState('')
  const [date, setDate] = useState(today())
  const { confirm } = useUi()
  const { busy, run } = useAction()
  return (
    <Modal
      open
      onClose={onClose}
      title={`إلغاء المصروف ${expense.expense_no}`}
      width="max-w-md"
      footer={
        <>
          <Button onClick={onClose}>تراجع</Button>
          <Button
            variant="danger"
            loading={busy}
            onClick={async () => {
              if (await confirm({ title: 'تأكيد الإلغاء', body: `سيُسجل قيد عكسي بقيمة ${formatEGP(-expense.amount)} بتاريخ ${date}.`, confirmText: 'إلغاء المصروف', danger: true }))
                run(async () => {
                  await api('expenses.reverse', { id: expense.id, date, reason })
                  notifyChanged()
                  onClose()
                }, 'تم إلغاء المصروف')
            }}
          >
            إلغاء المصروف
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Notice>المصروف الأصلي يبقى في سجل يومه ({expense.business_date}) ويُسجل قيد عكسي بتاريخ الإلغاء.</Notice>
        <Field label="تاريخ الإلغاء">
          <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Field label="السبب *">
          <Input value={reason} onChange={(e) => setReason(e.target.value)} autoFocus />
        </Field>
      </div>
    </Modal>
  )
}
