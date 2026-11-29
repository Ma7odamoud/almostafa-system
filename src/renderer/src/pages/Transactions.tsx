import { useState } from 'react'
import { Search } from 'lucide-react'
import type { Fabric, Lookup, Paged, TransactionRow } from '@shared/types'
import { addDays, today } from '@shared/dates'
import { api, useAsync, useDebounced } from '../lib/api'
import { TX_TYPE_LABEL } from '../lib/labels'
import { Button, Card, Empty, Input, Loading, PageHeader, Pagination, Select } from '../components/ui'
import { FabricPicker } from '../components/FabricPicker'
import { TxTable } from './Reports'
import { SaleDetail } from './Sales'
import { OrderDetailStandalone } from './Tailoring'

export function Transactions() {
  const [from, setFrom] = useState(addDays(today(), -30))
  const [to, setTo] = useState(today())
  const [type, setType] = useState('')
  const [fabricId, setFabricId] = useState<number | null>(null)
  const [typeId, setTypeId] = useState('')
  const [cat, setCat] = useState('')
  const [search, setSearch] = useState('')
  const [page, setPage] = useState(1)
  const [openSale, setOpenSale] = useState<number | null>(null)
  const [openOrder, setOpenOrder] = useState<number | null>(null)
  const q = useDebounced(search)
  const fabrics = useAsync(() => api<Fabric[]>('fabrics.list', { includeArchived: true }), [])
  const types = useAsync(() => api<Lookup[]>('types.list'), [])
  const cats = useAsync(() => api<Lookup[]>('categories.list', true), [])
  const tx = useAsync(
    () =>
      api<Paged<TransactionRow>>('reports.transactions', {
        page,
        pageSize: 50,
        from: from || null,
        to: to || null,
        types: type ? [type] : null,
        fabricId,
        typeId: typeId ? Number(typeId) : null,
        categoryId: cat ? Number(cat) : null,
        search: q || null
      }),
    [page, from, to, type, fabricId, typeId, cat, q]
  )
  const resetPage = <T,>(fn: (v: T) => void) => (v: T) => (fn(v), setPage(1))

  return (
    <>
      <PageHeader title="سجل المعاملات" subtitle="كل عملية مالية مسجلة — مرتبة بالتاريخ، مع الإلغاءات والتسويات" />
      <Card pad={false}>
        <div className="grid grid-cols-2 gap-2 border-b border-ink-100 p-3 lg:grid-cols-4 xl:grid-cols-8">
          <Input type="date" value={from} onChange={(e) => resetPage(setFrom)(e.target.value)} title="من" />
          <Input type="date" value={to} onChange={(e) => resetPage(setTo)(e.target.value)} title="إلى" />
          <Select value={type} onChange={(e) => resetPage(setType)(e.target.value)}>
            <option value="">كل أنواع المعاملات</option>
            {Object.entries(TX_TYPE_LABEL).map(([k, v]) => (
              <option key={k} value={k}>
                {v}
              </option>
            ))}
          </Select>
          <div className="col-span-2">
            <FabricPicker fabrics={fabrics.data ?? []} value={fabricId} onChange={(f) => resetPage(setFabricId)(f?.id ?? null)} showStock={false} />
          </div>
          <Select value={typeId} onChange={(e) => resetPage(setTypeId)(e.target.value)}>
            <option value="">كل أنواع القماش</option>
            {types.data?.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </Select>
          <Select value={cat} onChange={(e) => resetPage(setCat)(e.target.value)}>
            <option value="">كل بنود المصروفات</option>
            {cats.data?.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </Select>
          <div className="relative">
            <Search className="absolute right-3 top-3 size-4 text-ink-300" />
            <Input className="pr-9" placeholder="رقم مستند / بيان" value={search} onChange={(e) => resetPage(setSearch)(e.target.value)} />
          </div>
        </div>
        <div className="flex items-center gap-2 border-b border-ink-100 px-3 py-2">
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setFrom('')
              setTo('')
              setType('')
              setFabricId(null)
              setTypeId('')
              setCat('')
              setSearch('')
              setPage(1)
            }}
          >
            مسح الفلاتر
          </Button>
          <span className="text-xs text-ink-400">اضغط على فاتورة بيع أو طلب تفصيل لعرض التفاصيل</span>
        </div>
        {tx.loading && !tx.data ? (
          <Loading />
        ) : !tx.data?.rows.length ? (
          <Empty>لا توجد معاملات مطابقة</Empty>
        ) : (
          <>
            <TxTable
              rows={tx.data.rows}
              onOpen={(r) => {
                if (r.type === 'SALE') setOpenSale(r.doc_id)
                else if (r.type === 'TAILORING' || r.type === 'PAYMENT') setOpenOrder(r.doc_id)
              }}
            />
            <Pagination page={page} pageSize={50} total={tx.data.total} onPage={setPage} />
          </>
        )}
      </Card>
      {openSale && <SaleDetail id={openSale} onClose={() => setOpenSale(null)} />}
      {openOrder && <OrderDetailStandalone id={openOrder} onClose={() => setOpenOrder(null)} />}
    </>
  )
}
