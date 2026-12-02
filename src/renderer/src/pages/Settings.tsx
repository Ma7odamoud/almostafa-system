import { useEffect, useState } from 'react'
import { Archive, ArchiveRestore, Pencil, Plus, RotateCcw, Trash2 } from 'lucide-react'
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
      <ResetData onDone={onReload} />
    </>
  )
}

function ResetData({ onDone }: { onDone: () => void }) {
  const sync = useAsync(() => api<{ recording: boolean } | null>('sync.status').catch(() => null), [])
  if (sync.data?.recording)
    return (
      <Card className="mt-4" title="بدء من جديد — مسح كل البيانات">
        <Notice tone="warn">
          الزرار ده اتقفل بعد ما المزامنة مع السحابة بدأت: المسح هنا ما بيمسحش السحابة، والبيانات كانت هترجع تاني مع المزامنة.
        </Notice>
      </Card>
    )
  return <ResetDataCard onDone={onDone} />
}

function ResetDataCard({ onDone }: { onDone: () => void }) {
  const [open, setOpen] = useState(false)
  const [keep, setKeep] = useState(true)
  const [word, setWord] = useState('')
  const { busy, run } = useAction()
  const { toast } = useUi()
  return (
    <Card className="mt-4 border-red-200" title={<span className="text-red-700">بدء من جديد — مسح كل البيانات</span>}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-3xl text-sm leading-7 text-ink-600">
          يمسح كل المبيعات والمشتريات وطلبات التفصيل والمصروفات وحركات المخزون، ويبدأ البرنامج من الصفر. إعدادات المحل تبقى كما هي.
          <br />
          <b>قبل المسح تؤخذ نسخة احتياطية كاملة تلقائياً</b> — يمكنك الرجوع إليها من شاشة النسخ الاحتياطي لو احتجت.
        </p>
        <Button variant="danger" icon={<RotateCcw className="size-4" />} onClick={() => (setWord(''), setOpen(true))}>
          مسح كل البيانات...
        </Button>
      </div>
      <Modal
        open={open}
        onClose={() => setOpen(false)}
        title="تأكيد مسح كل البيانات"
        width="max-w-lg"
        footer={
          <>
            <Button onClick={() => setOpen(false)}>تراجع</Button>
            <Button
              variant="danger"
              loading={busy}
              disabled={word.trim() !== 'مسح'}
              onClick={() =>
                run(async () => {
                  const r = await api<{ safetyBackup: string }>('system.reset', { keepCatalog: keep, confirm: word })
                  setOpen(false)
                  notifyChanged()
                  onDone()
                  toast(`تم مسح البيانات. نسخة الأمان محفوظة: ${r.safetyBackup.split(/[\/]/).pop()}`)
                })
              }
            >
              مسح نهائي
            </Button>
          </>
        }
      >
        <div className="flex flex-col gap-4 text-sm">
          <Notice tone="warn">لا يمكن التراجع عن هذه الخطوة إلا باستعادة نسخة الأمان التي ستؤخذ الآن.</Notice>
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-1" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
            <span>
              الاحتفاظ بقائمة الأقمشة والموردين والعملاء وأنواع الأقمشة وبنود المصروفات
              <span className="block text-xs text-ink-400">الأرصدة تصبح صفراً وتبدأ بإدخال مشتريات أو جرد جديد</span>
            </span>
          </label>
          <Field label='للتأكيد اكتب كلمة "مسح"'>
            <Input value={word} onChange={(e) => setWord(e.target.value)} autoFocus />
          </Field>
        </div>
      </Modal>
    </Card>
  )
}

function ShopSettings({ onSaved }: { onSaved: () => void }) {
  const s = useAsync(() => api<Record<string, string>>('settings.get'), [])
  const [name, setName] = useState('')
  const [week, setWeek] = useState('6')
  const [phone, setPhone] = useState('')
  const [address, setAddress] = useState('')
  const [footer, setFooter] = useState('')
  const { busy, run } = useAction()
  useEffect(() => {
    if (s.data) {
      setName(s.data.shop_name ?? '')
      setWeek(s.data.week_start ?? '6')
      setPhone(s.data.shop_phone ?? '')
      setAddress(s.data.shop_address ?? '')
      setFooter(s.data.invoice_footer ?? 'شكراً لتعاملكم معنا')
    }
  }, [s.data])
  return (
    <Card title="بيانات المحل">
      <div className="flex flex-col gap-3">
        <Field label="اسم المحل (يظهر في التقارير)">
          <Input value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="تليفون المحل (يظهر في الفاتورة)">
            <Input dir="ltr" value={phone} onChange={(e) => setPhone(e.target.value)} />
          </Field>
          <Field label="العنوان (يظهر في الفاتورة)">
            <Input value={address} onChange={(e) => setAddress(e.target.value)} />
          </Field>
        </div>
        <Field label="رسالة أسفل الفاتورة">
          <Input value={footer} onChange={(e) => setFooter(e.target.value)} />
        </Field>
        <Field label="أول يوم في الأسبوع (للتقارير الأسبوعية)">
          <Select value={week} onChange={(e) => setWeek(e.target.value)}>
            <option value="6">السبت</option>
            <option value="0">الأحد</option>
            <option value="1">الاثنين</option>
          </Select>
        </Field>
        <div className="text-xs text-ink-400">العملة: الجنيه المصري (ج.م)</div>
        <Button variant="primary" loading={busy} onClick={() => run(async () => (await api('settings.set', { shop_name: name, week_start: week, shop_phone: phone, shop_address: address, invoice_footer: footer }), onSaved()), 'تم الحفظ')}>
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
