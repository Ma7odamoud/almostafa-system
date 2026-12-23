import { Link } from 'react-router-dom'
import { useEffect, useState } from 'react'
import { CheckCircle2, CloudDownload, CloudUpload, GitCompare, Home, PlugZap, RefreshCw, Save, Send, Store, XCircle } from 'lucide-react'
import type { AppStatus } from '@shared/types'
import { api, useAsync } from '../lib/api'
import { Badge, Button, Card, ErrorBox, Field, Input, Modal, Notice, PageHeader, cx, useAction, useUi } from '../components/ui'

export interface CloudSettingsView {
  mode: 'local' | 'cloud'
  server: string
  database: string
  user: string
  hasPassword: boolean
  localDatabase: string
  demo: boolean
}

interface CheckItem {
  key: string
  label: string
  ok: boolean
  required: boolean
  detail: string
}
interface CheckReport {
  ok: boolean
  checkedAt: string
  items: CheckItem[]
}
interface TableStat {
  table: string
  rows: number
  checksum: number | null
  maxId: number | null
}
interface CompareResult {
  equal: boolean
  checkedAt: string
  tables: { table: string; local: TableStat; cloud: TableStat; equal: boolean }[]
}
interface UploadPreview {
  localDatabase: string
  localCollation: string
  cloudDatabase: string
  cloudCollation: string
  localSchema: number
  cloudSchema: number | null
  localRows: number
  cloudRows: number
  localSizeMb: number
  blockedReason: string | null
}
interface DownloadPreview {
  localDatabase: string
  cloudDatabase: string
  localSchema: number
  cloudSchema: number | null
  localRows: number
  cloudRows: number
  openConflicts: number
  blockedReason: string | null
}
interface DownloadResult {
  compare: CompareResult
  requeuedInbox: number
  resolvedConflicts: number
}

const CONFIRM_WORD = 'تأكيد'

const TABLE_LABELS: Record<string, string> = {
  settings: 'الإعدادات',
  fabric_types: 'أنواع الأقمشة',
  suppliers: 'الموردين',
  customers: 'العملاء',
  expense_categories: 'بنود المصروفات',
  fabrics: 'الأقمشة',
  purchases: 'فواتير الشراء',
  purchase_lines: 'بنود الشراء',
  sales: 'فواتير البيع',
  sale_lines: 'بنود البيع',
  tailoring_orders: 'طلبات التفصيل',
  tailoring_fabric_lines: 'قماش طلبات التفصيل',
  tailoring_entries: 'قيود التفصيل',
  tailoring_payments: 'دفعات التفصيل',
  expenses: 'المصروفات',
  stock_movements: 'حركات المخزون',
  audit_log: 'سجل المراجعة'
}

/** The cloud database: login, compatibility check, and (from the shop computer) upload and comparison. */
export function CloudDb({ status, onReload }: { status: AppStatus; onReload: () => void }) {
  const settings = useAsync(() => api<CloudSettingsView>('clouddb.get'), [])
  const s = settings.data
  return (
    <>
      <PageHeader
        title="الاتصال بالسحابة"
        subtitle={
          status.mode === 'cloud' ? (
            <span className="inline-flex items-center gap-1.5">
              <Home className="size-4" /> الجهاز ده متصل بالسحابة مباشرة (جهاز البيت) — للعرض بس في المرحلة دي
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5">
              <Store className="size-4" /> الجهاز ده شغال على قاعدة المحل: {status.database}
            </span>
          )
        }
      />
      {s && (
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
          <CloudLogin view={s} onSaved={settings.reload} />
          <CloudCheck enabled={!!s.server && s.hasPassword} />
          {status.mode === 'local' && !s.demo && <SyncCard enabled={!!s.server && s.hasPassword} />}
          {status.mode === 'local' && !s.demo && <UploadCard enabled={!!s.server && s.hasPassword} />}
          {status.mode === 'local' && !s.demo && <DownloadCard enabled={!!s.server && s.hasPassword} />}
          {status.mode === 'local' && !s.demo && <CompareCard enabled={!!s.server && s.hasPassword} />}
          <ModeCard view={s} status={status} onChanged={onReload} />
        </div>
      )}
      {s?.demo && (
        <div className="mt-4">
          <Notice tone="warn">السيستم فاتح على قاعدة التجربة، فالرفع للسحابة والتحويل لوضع السحابة مقفولين.</Notice>
        </div>
      )}
    </>
  )
}

export function CloudLogin({ view, onSaved }: { view: CloudSettingsView; onSaved: () => void }) {
  const [server, setServer] = useState(view.server)
  const [database, setDatabase] = useState(view.database)
  const [user, setUser] = useState(view.user)
  const [password, setPassword] = useState('')
  const { busy, run } = useAction()
  return (
    <Card title="بيانات الدخول للسحابة">
      <div className="flex flex-col gap-3">
        <p className="text-[13px] leading-6 text-ink-500">
          البيانات دي من لوحة تحكم الاستضافة، صفحة قاعدة البيانات. كلمة السر بتتحفظ متشفرة على الجهاز ده بس، ومش بتظهر تاني.
        </p>
        <Field label="عنوان السيرفر" hint="العنوان اللي فيه كلمة public من جزء الدخول من بره">
          <Input dir="ltr" value={server} onChange={(e) => setServer(e.target.value)} placeholder="dbXXXX.public.databaseasp.net" />
        </Field>
        <Field label="اسم القاعدة">
          <Input dir="ltr" value={database} onChange={(e) => setDatabase(e.target.value)} placeholder="dbXXXX" />
        </Field>
        <Field label="اسم المستخدم">
          <Input dir="ltr" value={user} onChange={(e) => setUser(e.target.value)} autoComplete="off" />
        </Field>
        <Field label="كلمة السر" hint={view.hasPassword ? 'متحفوظة. سيبها فاضية لو مش عايز تغيرها' : undefined}>
          <Input dir="ltr" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" />
        </Field>
        <div>
          <Button
            variant="primary"
            icon={<Save className="size-4" />}
            loading={busy}
            onClick={() =>
              run(async () => {
                await api('clouddb.save', { server, database, user, password: password || undefined })
                setPassword('')
                onSaved()
              }, 'اتحفظت بيانات الدخول')
            }
          >
            حفظ
          </Button>
        </div>
      </div>
    </Card>
  )
}

function CloudCheck({ enabled }: { enabled: boolean }) {
  const [report, setReport] = useState<CheckReport | null>(null)
  const { busy, run } = useAction()
  return (
    <Card
      title="فحص السحابة"
      actions={
        <Button size="sm" variant="primary" icon={<PlugZap className="size-4" />} disabled={!enabled} loading={busy} onClick={() => run(async () => setReport(await api<CheckReport>('clouddb.check')))}>
          ابدأ الفحص
        </Button>
      }
    >
      <p className="mb-3 text-[13px] leading-6 text-ink-500">
        بيجرب من الجهاز ده الاتصال الحقيقي، وكل الصلاحيات اللي الخطة محتاجاها. أي حاجة بيعملها للتجربة بتتلغي في الآخر، وما بيلمسش بياناتك.
      </p>
      {busy && <p className="text-sm text-ink-500">جاري الفحص… ممكن ياخد دقيقة.</p>}
      {report && (
        <div className="flex flex-col gap-2">
          <div className={cx('rounded-lg p-3 text-sm font-bold', report.ok ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-700')}>
            {report.ok ? 'السحابة جاهزة لكل اللي الخطة محتاجاه' : 'فيه حاجة مهمة مش شغالة. صور الشاشة دي وابعتهالي'}
          </div>
          <ul className="flex flex-col divide-y divide-ink-100">
            {report.items.map((i) => (
              <li key={i.key} className="flex items-start gap-2 py-2 text-[13px]">
                {i.ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600" /> : <XCircle className={cx('mt-0.5 size-4 shrink-0', i.required ? 'text-red-600' : 'text-amber-500')} />}
                <div className="min-w-0">
                  <div className="font-semibold text-ink-800">
                    {i.label} {!i.required && <span className="font-normal text-ink-400">(مش إجباري)</span>}
                  </div>
                  <div className="break-words text-ink-500">{i.detail}</div>
                </div>
              </li>
            ))}
          </ul>
          <div className="text-xs text-ink-400">وقت الفحص: {new Date(report.checkedAt).toLocaleString('ar-EG')}</div>
        </div>
      )}
    </Card>
  )
}

function CompareTable({ result }: { result: CompareResult }) {
  return (
    <div className="flex flex-col gap-2">
      <div className={cx('rounded-lg p-3 text-sm font-bold', result.equal ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-700')}>
        {result.equal ? 'كل حاجة متطابقة ✓' : 'فيه اختلاف. ما تصلحش حاجة بإيدك، صور الشاشة وابعتهالي'}
      </div>
      <table className="w-full text-[13px]">
        <thead>
          <tr className="text-ink-400">
            <th className="py-1 text-start font-semibold">الجدول</th>
            <th className="py-1 text-start font-semibold">المحل</th>
            <th className="py-1 text-start font-semibold">السحابة</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {result.tables.map((t) => (
            <tr key={t.table} className="border-t border-ink-100">
              <td className="py-1.5">{TABLE_LABELS[t.table] ?? t.table}</td>
              <td className="py-1.5 tabular-nums">{t.local.rows.toLocaleString('ar-EG')}</td>
              <td className="py-1.5 tabular-nums">{t.cloud.rows.toLocaleString('ar-EG')}</td>
              <td className="py-1.5">{t.equal ? <Badge tone="green">متطابق</Badge> : <Badge tone="red">مختلف</Badge>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="text-xs text-ink-400">وقت المقارنة: {new Date(result.checkedAt).toLocaleString('ar-EG')}</div>
    </div>
  )
}

interface SyncStatus {
  recording: boolean
  pending: number
  conflict: number
  sent: number
  lastSentAt: string | null
  lastAttemptAt: string | null
  lastError: string | null
  sending: boolean
}

/** Shop computer: start the sync once, then watch what is waiting to reach the cloud. */
function SyncCard({ enabled }: { enabled: boolean }) {
  const st = useAsync(() => api<SyncStatus | null>('sync.status'), [])
  const { busy, run } = useAction()
  const { confirm, toast } = useUi()
  const reload = st.reload
  useEffect(() => {
    const t = setInterval(reload, 10_000)
    return () => clearInterval(t)
  }, [reload])
  const s = st.data
  return (
    <Card
      title="المزامنة مع السحابة"
      actions={
        s?.recording ? (
          <Button size="sm" icon={<Send className="size-4" />} loading={busy} onClick={() => run(async () => (await api('sync.send'), reload()))}>
            ابعت دلوقتي
          </Button>
        ) : (
          <Button
            size="sm"
            icon={<RefreshCw className="size-4" />}
            disabled={!enabled || !s}
            loading={busy}
            onClick={async () => {
              const ok = await confirm({
                title: 'بدء المزامنة',
                body: 'السيستم هيتأكد الأول إن السحابة مطابقة للمحل. بعد كده أي عملية تسجلها هتتبعت للسحابة لوحدها، حتى لو النت قطع ورجع.'
              })
              if (ok)
                await run(async () => {
                  await api('sync.start')
                  toast('المزامنة بدأت')
                  reload()
                })
            }}
          >
            ابدأ المزامنة
          </Button>
        )
      }
    >
      {st.error && <ErrorBox>{st.error}</ErrorBox>}
      {s && !s.recording && (
        <p className="text-[13px] leading-6 text-ink-500">
          المزامنة لسه ما بدأتش. لازم السحابة تكون نسخة مطابقة من المحل الأول: ارفع نسخة كاملة، واتأكد إن المقارنة طالعة متطابقة، وبعدين دوس "ابدأ المزامنة".
        </p>
      )}
      {s?.recording && (
        <table className="w-full text-[13px]">
          <tbody>
            <Row k="عمليات مستنية تتبعت" v={<Badge tone={s.pending ? 'amber' : 'green'}>{s.pending}</Badge>} />
            <Row
              k="تعارضات محتاجة قرارك"
              v={
                s.conflict ? (
                  <Link to="/sync-conflicts" className="underline">
                    <Badge tone="red">{s.conflict}</Badge> افتح شاشة التعارضات
                  </Link>
                ) : (
                  <Badge tone="green">0</Badge>
                )
              }
            />
            <Row k="عمليات وصلت السحابة" v={s.sent} />
            <Row k="آخر إرسال ناجح" v={s.lastSentAt ?? '—'} />
            {s.lastError && <Row k="آخر مشكلة" v={<span className="text-red-600">{s.lastError}</span>} />}
          </tbody>
        </table>
      )}
      {s?.recording && <WorkerRow />}
    </Card>
  )
}

interface WorkerInfo {
  installed: boolean
  running: boolean
  lastSeen: string | null
  logFile: string
}

/** The background sync that keeps working when the system is closed (starts with Windows). */
function WorkerRow() {
  const info = useAsync(() => api<WorkerInfo>('sync.worker'), [])
  const { busy, run } = useAction()
  const { confirm } = useUi()
  const w = info.data
  if (!w) return null
  return (
    <div className="mt-4 border-t border-ink-100 pt-3 text-[13px] leading-6">
      <div className="mb-2 flex items-center justify-between gap-2">
        <b>المزامنة في الخلفية</b>
        {w.installed ? (
          <Badge tone={w.running ? 'green' : 'amber'}>{w.running ? 'شغالة' : 'متثبتة ومش شغالة دلوقتي'}</Badge>
        ) : (
          <Badge tone="gray">مش متثبتة</Badge>
        )}
      </div>
      <p className="text-ink-500">
        بتبعت العمليات وتجيب تغييرات السحابة كل ربع دقيقة، حتى والسيستم مقفول، وبتشتغل لوحدها أول ما تدخل على ويندوز.
        {w.lastSeen && <> آخر مرة اشتغلت: {w.lastSeen}</>}
      </p>
      <div className="mt-2">
        {w.installed ? (
          <Button
            size="sm"
            variant="danger"
            loading={busy}
            onClick={async () => {
              if (await confirm({ title: 'إيقاف المزامنة في الخلفية', body: 'العمليات هتتبعت بس والسيستم مفتوح.' }))
                await run(async () => (await api('sync.workerRemove'), info.reload()))
            }}
          >
            إيقاف المزامنة في الخلفية
          </Button>
        ) : (
          <Button size="sm" icon={<RefreshCw className="size-4" />} loading={busy} onClick={() => run(async () => (await api('sync.workerInstall'), info.reload()))}>
            شغّلها مع ويندوز
          </Button>
        )}
      </div>
    </div>
  )
}

function CompareCard({ enabled }: { enabled: boolean }) {
  const [result, setResult] = useState<CompareResult | null>(null)
  const { busy, run } = useAction()
  return (
    <Card
      title="مقارنة المحل بالسحابة"
      actions={
        <Button size="sm" icon={<GitCompare className="size-4" />} disabled={!enabled} loading={busy} onClick={() => run(async () => setResult(await api<CompareResult>('clouddb.compare')))}>
          قارن
        </Button>
      }
    >
      <p className="mb-3 text-[13px] leading-6 text-ink-500">بيقارن عدد السجلات ومحتواها في كل جدول بين قاعدة المحل والسحابة. ده الزرار اللي في قايمة المقارنة اليومية.</p>
      {result && <CompareTable result={result} />}
    </Card>
  )
}

function UploadCard({ enabled }: { enabled: boolean }) {
  const [preview, setPreview] = useState<UploadPreview | null>(null)
  const [word, setWord] = useState('')
  const [result, setResult] = useState<CompareResult | null>(null)
  const prep = useAction()
  const up = useAction()
  const { toast } = useUi()
  return (
    <Card
      title="رفع نسخة كاملة من المحل للسحابة"
      actions={
        <Button
          size="sm"
          variant="brand"
          icon={<CloudUpload className="size-4" />}
          disabled={!enabled}
          loading={prep.busy}
          onClick={() =>
            prep.run(async () => {
              setWord('')
              setResult(null)
              setPreview(await api<UploadPreview>('clouddb.preview'))
            })
          }
        >
          رفع…
        </Button>
      }
    >
      <p className="text-[13px] leading-6 text-ink-500">
        بيبدل كل بيانات السيستم في السحابة ببيانات المحل، بنفس أرقام الفواتير. بيحصل مرة واحدة: لو النت قطع في النص، السحابة بترجع زي ما كانت. ده شبكة الأمان لو أي حاجة حصلت للسحابة.
      </p>
      {result && (
        <div className="mt-3">
          <CompareTable result={result} />
        </div>
      )}
      <Modal
        open={!!preview}
        onClose={() => !up.busy && setPreview(null)}
        title="تأكيد الرفع للسحابة"
        width="max-w-lg"
        footer={
          <>
            <Button onClick={() => setPreview(null)} disabled={up.busy}>
              تراجع
            </Button>
            <Button
              variant="brand"
              loading={up.busy}
              disabled={!!preview?.blockedReason || word.trim() !== CONFIRM_WORD}
              onClick={() =>
                up.run(async () => {
                  const r = await api<CompareResult>('clouddb.upload', { confirm: word })
                  setResult(r)
                  setPreview(null)
                  toast(r.equal ? 'الرفع خلص، والسحابة متطابقة مع المحل' : 'الرفع خلص، لكن المقارنة لقت اختلاف', r.equal ? 'ok' : 'err')
                })
              }
            >
              ابدأ الرفع
            </Button>
          </>
        }
      >
        {preview && (
          <div className="flex flex-col gap-3 text-sm leading-7 text-ink-700">
            {preview.blockedReason && <ErrorBox>{preview.blockedReason}</ErrorBox>}
            <table className="w-full text-[13px]">
              <tbody>
                <Row k="قاعدة المحل اللي هتترفع" v={<b dir="ltr">{preview.localDatabase}</b>} />
                <Row k="حجمها" v={`${preview.localSizeMb} ميجا`} />
                <Row k="عدد السجلات في المحل" v={preview.localRows.toLocaleString('ar-EG')} />
                <Row k="قاعدة السحابة" v={<span dir="ltr">{preview.cloudDatabase}</span>} />
                <Row k="عدد السجلات الموجودة في السحابة (هتتمسح)" v={preview.cloudRows.toLocaleString('ar-EG')} />
                <Row
                  k="ترتيب الحروف"
                  v={preview.localCollation === preview.cloudCollation ? 'متطابق' : <span dir="ltr">{`${preview.localCollation} → ${preview.cloudCollation}`}</span>}
                />
              </tbody>
            </table>
            {!preview.blockedReason && (
              <>
                <Notice tone="warn">
                  أي حاجة اتسجلت على السحابة ومش موجودة في المحل هتتمسح. في المرحلة دي ما فيش حد بيسجل على السحابة، فده طبيعي. ما تقفلش الجهاز لحد ما الرفع يخلص.
                </Notice>
                <Field label={`اكتب كلمة "${CONFIRM_WORD}" للمتابعة`}>
                  <Input value={word} onChange={(e) => setWord(e.target.value)} autoFocus />
                </Field>
              </>
            )}
            {up.busy && <p className="text-ink-500">جاري الرفع… ممكن ياخد كذا دقيقة على النت.</p>}
          </div>
        )}
      </Modal>
    </Card>
  )
}

function DownloadCard({ enabled }: { enabled: boolean }) {
  const [preview, setPreview] = useState<DownloadPreview | null>(null)
  const [word, setWord] = useState('')
  const [result, setResult] = useState<DownloadResult | null>(null)
  const prep = useAction()
  const dl = useAction()
  const { toast } = useUi()
  return (
    <Card
      title="سحب نسخة كاملة من السحابة للمحل"
      actions={
        <Button
          size="sm"
          icon={<CloudDownload className="size-4" />}
          disabled={!enabled}
          loading={prep.busy}
          onClick={() =>
            prep.run(async () => {
              setWord('')
              setResult(null)
              setPreview(await api<DownloadPreview>('clouddb.downloadPreview'))
            })
          }
        >
          سحب من السحابة…
        </Button>
      }
    >
      <p className="text-[13px] leading-6 text-ink-500">
        استخدم ده لو غيرت الهارد أو نقلت السيستم على جهاز جديد أو استعدت نسخة أقدم من السحابة. بيبدّل بيانات الجهاز ده بنسخة السحابة الكاملة (وبياخد نسخة أمان تلقائية الأول)، ولو فيه عمليات من التليفون وقفت بسبب تعارضات المزامنة بيعيد تنفيذها تلقائياً من غير تكرار.
      </p>
      {result && (
        <div className="mt-3 flex flex-col gap-2">
          {result.requeuedInbox > 0 && (
            <Notice tone="info">تمت إعادة تشغيل {result.requeuedInbox} عملية من تطبيق التليفون ومزامنتها تلقائياً.</Notice>
          )}
          <CompareTable result={result.compare} />
        </div>
      )}
      <Modal
        open={!!preview}
        onClose={() => !dl.busy && setPreview(null)}
        title="تأكيد السحب من السحابة للمحل"
        width="max-w-lg"
        footer={
          <>
            <Button onClick={() => setPreview(null)} disabled={dl.busy}>
              تراجع
            </Button>
            <Button
              variant="primary"
              loading={dl.busy}
              disabled={!!preview?.blockedReason || word.trim() !== CONFIRM_WORD}
              onClick={() =>
                dl.run(async () => {
                  const r = await api<DownloadResult>('clouddb.download', { confirm: word, requeueFailedInbox: true })
                  setResult(r)
                  setPreview(null)
                  toast(
                    r.requeuedInbox > 0
                      ? `تم السحب من السحابة وإعادة مزامنة ${r.requeuedInbox} عملية من التليفون`
                      : 'تم السحب من السحابة بنجاح والمحل بقى مطابق للسحابة',
                    'ok'
                  )
                })
              }
            >
              ابدأ السحب
            </Button>
          </>
        }
      >
        {preview && (
          <div className="flex flex-col gap-3 text-sm leading-7 text-ink-700">
            {preview.blockedReason && <ErrorBox>{preview.blockedReason}</ErrorBox>}
            <table className="w-full text-[13px]">
              <tbody>
                <Row k="قاعدة السحابة (اللي هتتسحب)" v={<b dir="ltr">{preview.cloudDatabase}</b>} />
                <Row k="عدد السجلات في السحابة" v={preview.cloudRows.toLocaleString('ar-EG')} />
                <Row k="قاعدة المحل (اللي هتتبدّل)" v={<span dir="ltr">{preview.localDatabase}</span>} />
                <Row k="عدد السجلات الحالية في المحل" v={preview.localRows.toLocaleString('ar-EG')} />
                {preview.openConflicts > 0 && (
                  <Row k="تعارضات مفتوحة هتتحل" v={<Badge tone="amber">{preview.openConflicts}</Badge>} />
                )}
              </tbody>
            </table>
            {!preview.blockedReason && (
              <>
                <Notice tone="warn">
                  البيانات الحالية على الجهاز ده هتتبدّل بنسخة السحابة، وهتتاخد نسخة أمان تلقائية الأول.
                  {preview.openConflicts > 0 && ' العمليات اللي كانت جاية من التليفون ووقفت في التعارضات هتتّعاد تلقائياً بعد السحب.'}
                </Notice>
                <Field label={`اكتب كلمة "${CONFIRM_WORD}" للمتابعة`}>
                  <Input value={word} onChange={(e) => setWord(e.target.value)} autoFocus />
                </Field>
              </>
            )}
            {dl.busy && <p className="text-ink-500">جاري السحب من السحابة… ممكن ياخد دقيقة على النت.</p>}
          </div>
        )}
      </Modal>
    </Card>
  )
}

function Row({ k, v }: { k: string; v: React.ReactNode }) {
  return (
    <tr className="border-b border-ink-100 last:border-0">
      <td className="py-1.5 text-ink-500">{k}</td>
      <td className="py-1.5">{v}</td>
    </tr>
  )
}

function ModeCard({ view, status, onChanged }: { view: CloudSettingsView; status: AppStatus; onChanged: () => void }) {
  const { busy, run } = useAction()
  const { confirm } = useUi()
  const toCloud = status.mode === 'local'
  return (
    <Card title="نوع الجهاز">
      <div className="flex flex-col gap-3 text-[13px] leading-6 text-ink-600">
        <p>
          <b>جهاز المحل</b> شغال على قاعدة بيانات على الجهاز نفسه، وهو اللي بيرفع للسحابة.
          <br />
          <b>جهاز البيت</b> بيفتح السحابة مباشرة. في المرحلة دي للعرض والتقارير بس، لأن السحابة بتتبدل مع كل رفع من المحل.
        </p>
        <div>
          <Button
            icon={toCloud ? <Home className="size-4" /> : <Store className="size-4" />}
            disabled={view.demo || (toCloud && !(view.server && view.hasPassword))}
            loading={busy}
            onClick={async () => {
              const ok = await confirm({
                title: toCloud ? 'تحويل الجهاز ده لجهاز البيت' : 'رجوع لقاعدة الجهاز',
                body: toCloud
                  ? 'الجهاز ده هيفتح السحابة مباشرة، للعرض بس. ما تعملش كده على جهاز المحل.'
                  : 'الجهاز ده هيرجع يشتغل على قاعدة البيانات اللي عليه.'
              })
              if (ok) await run(async () => (await api('clouddb.setMode', { mode: toCloud ? 'cloud' : 'local' }), onChanged()))
            }}
          >
            {toCloud ? 'الجهاز ده جهاز البيت: افتح السحابة' : 'رجوع لقاعدة الجهاز'}
          </Button>
        </div>
      </div>
    </Card>
  )
}
