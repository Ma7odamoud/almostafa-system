import { useEffect, useState } from 'react'
import { Archive, ArchiveRestore, Pencil, Plus, Trash2 } from 'lucide-react'
import type { AppStatus, Lookup } from '@shared/types'
import { api, notifyChanged, useAsync } from '../lib/api'
import { Badge, Button, Card, Field, Input, Modal, Notice, PageHeader, Select, useAction, useUi } from '../components/ui'

export function Settings({ status, onReload }: { status: AppStatus; onReload: () => void }) {
  return (
    <>
      <PageHeader title="الإعدادات" />
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <ShopSettings onSaved={onReload} />
        <ConnectionSettings status={status} onSaved={onReload} />
        <LookupManager
          title="أنواع الأقمشة"
          listMethod="types.list"
          saveMethod="types.save"
          remove={async (l) => {
            await api('types.remove', l.id)
          }}
          canRemove={(l) => !l.usage}
        />
        <LookupManager
          title="بنود المصروفات"
          listMethod="categories.list"
          listArg
          saveMethod="categories.save"
          archive={async (l, archived) => {
            await api('categories.archive', { id: l.id, archived })
          }}
          note="مشتريات القماش ليست بند مصروفات — تسجل من شاشة المخزن."
        />
        <LookupManager
          title="الموردون"
          listMethod="suppliers.list"
          listArg
          saveMethod="suppliers.save"
          withPhone
          archive={async (l, archived) => {
            await api('suppliers.archive', { id: l.id, archived })
          }}
        />
      </div>
    </>
  )
}

function ShopSettings({ onSaved }: { onSaved: () => void }) {
  const s = useAsync(() => api<Record<string, string>>('settings.get'), [])
  const [name, setName] = useState('')
  const [week, setWeek] = useState('6')
  const { busy, run } = useAction()
  useEffect(() => {
    if (s.data) {
      setName(s.data.shop_name ?? '')
      setWeek(s.data.week_start ?? '6')
    }
  }, [s.data])
  return (
    <Card title="بيانات المحل">
      <div className="flex flex-col gap-3">
        <Field label="اسم المحل (يظهر في التقارير)">
          <Input value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="أول يوم في الأسبوع (للتقارير الأسبوعية)">
          <Select value={week} onChange={(e) => setWeek(e.target.value)}>
            <option value="6">السبت</option>
            <option value="0">الأحد</option>
            <option value="1">الاثنين</option>
          </Select>
        </Field>
        <div className="text-xs text-ink-400">العملة: الجنيه المصري (ج.م)</div>
        <Button variant="primary" loading={busy} onClick={() => run(async () => (await api('settings.set', { shop_name: name, week_start: week }), onSaved()), 'تم الحفظ')}>
          حفظ
        </Button>
      </div>
    </Card>
  )
}

function ConnectionSettings({ status, onSaved }: { status: AppStatus; onSaved: () => void }) {
  const [server, setServer] = useState(status.server)
  const [database, setDatabase] = useState(status.database)
  const { confirm } = useUi()
  const { busy, run } = useAction()
  return (
    <Card title="قاعدة البيانات (Microsoft SQL Server)">
      <div className="flex flex-col gap-3">
        <div className="grid grid-cols-2 gap-3">
          <Field label="الخادم">
            <Input dir="ltr" value={server} onChange={(e) => setServer(e.target.value)} />
          </Field>
          <Field label="قاعدة البيانات">
            <Input dir="ltr" value={database} onChange={(e) => setDatabase(e.target.value)} />
          </Field>
        </div>
        <div className="text-xs text-ink-400">
          الاتصال عبر ODBC Driver 18 بمصادقة Windows · إصدار المخطط {status.schemaVersion ?? '—'}
        </div>
        <Button
          loading={busy}
          onClick={async () => {
            if (server === status.server && database === status.database) return
            if (await confirm({ title: 'تغيير قاعدة البيانات', body: 'سيتم الاتصال بقاعدة البيانات الجديدة (وإنشاؤها إن لم تكن موجودة). البيانات الحالية تبقى في قاعدتها كما هي.', confirmText: 'اتصال' }))
              run(async () => {
                const s = await api<AppStatus>('app.reconnect', { server, database })
                if (!s.connected) throw new Error(s.error ?? 'تعذر الاتصال')
                notifyChanged()
                onSaved()
              }, 'تم الاتصال')
          }}
        >
          حفظ واتصال
        </Button>
      </div>
    </Card>
  )
}

function LookupManager({
  title,
  listMethod,
  listArg,
  saveMethod,
  withPhone,
  remove,
  canRemove,
  archive,
  note
}: {
  title: string
  listMethod: string
  listArg?: boolean
  saveMethod: string
  withPhone?: boolean
  remove?: (l: Lookup) => Promise<void>
  canRemove?: (l: Lookup) => boolean
  archive?: (l: Lookup, archived: boolean) => Promise<void>
  note?: string
}) {
  const list = useAsync(() => api<Lookup[]>(listMethod, listArg), [listMethod])
  const [edit, setEdit] = useState<Partial<Lookup> | null>(null)
  const { busy, run } = useAction()
  return (
    <Card
      title={title}
      pad={false}
      actions={
        <Button size="sm" icon={<Plus className="size-4" />} onClick={() => setEdit({ name: '' })}>
          إضافة
        </Button>
      }
    >
      {note && (
        <div className="p-3 pb-0">
          <Notice>{note}</Notice>
        </div>
      )}
      <div className="max-h-80 overflow-y-auto">
        <table className="tbl">
          <tbody>
            {list.data?.map((l) => (
              <tr key={l.id}>
                <td className={l.is_archived ? 'text-ink-300 line-through' : 'font-semibold'}>
                  {l.name} {l.is_system && <Badge>أساسي</Badge>}
                </td>
                {withPhone && <td className="num text-ink-500">{l.phone ?? ''}</td>}
                <td className="text-xs text-ink-400">{l.usage ? `${l.usage} استخدام` : ''}</td>
                <td className="text-left">
                  <Button size="sm" variant="ghost" icon={<Pencil className="size-4" />} onClick={() => setEdit(l)} />
                  {archive && (
                    <Button
                      size="sm"
                      variant="ghost"
                      icon={l.is_archived ? <ArchiveRestore className="size-4" /> : <Archive className="size-4" />}
                      onClick={() => run(async () => (await archive(l, !l.is_archived), list.reload()))}
                      title={l.is_archived ? 'إلغاء الأرشفة' : 'أرشفة'}
                    />
                  )}
                  {remove && (!canRemove || canRemove(l)) && (
                    <Button size="sm" variant="ghost" icon={<Trash2 className="size-4" />} onClick={() => run(async () => (await remove(l), list.reload()), 'تم الحذف')} />
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {edit && (
        <Modal
          open
          onClose={() => setEdit(null)}
          title={edit.id ? `تعديل ${edit.name}` : `إضافة — ${title}`}
          width="max-w-md"
          footer={
            <>
              <Button onClick={() => setEdit(null)}>إلغاء</Button>
              <Button
                variant="primary"
                loading={busy}
                onClick={() =>
                  run(async () => {
                    await api(saveMethod, { id: edit.id ?? null, name: edit.name, ...(withPhone ? { phone: edit.phone || null, notes: edit.notes || null } : {}) })
                    setEdit(null)
                    list.reload()
                    notifyChanged()
                  }, 'تم الحفظ')
                }
              >
                حفظ
              </Button>
            </>
          }
        >
          <div className="flex flex-col gap-3">
            <Field label="الاسم">
              <Input value={edit.name ?? ''} onChange={(e) => setEdit({ ...edit, name: e.target.value })} autoFocus />
            </Field>
            {withPhone && (
              <Field label="التليفون">
                <Input dir="ltr" value={edit.phone ?? ''} onChange={(e) => setEdit({ ...edit, phone: e.target.value })} />
              </Field>
            )}
          </div>
        </Modal>
      )}
    </Card>
  )
}
