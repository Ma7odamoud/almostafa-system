import { useState } from 'react'
import { Cloud, CloudDownload, CloudUpload, ExternalLink, Link2, Unlink } from 'lucide-react'
import { api, notifyChanged, useAsync } from '../lib/api'
import { Badge, Button, Card, Empty, ErrorBox, Field, Input, Loading, Notice, NumInput, useAction, useUi } from '../components/ui'

interface CloudStatus {
  configured: boolean
  linked: boolean
  email: string | null
  auto: boolean
  keep: number
  lastUpload: string | null
  lastError: string | null
  busy: boolean
  clientIdHint: string | null
}

interface CloudFile {
  id: string
  name: string
  size: number
  created: string
  kind: string
}

const size = (b: number) => (b > 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.ceil(b / 1024)} KB`)
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('ar-EG') : '—')

/** Google Drive: link account, daily automatic upload, manual upload, restore from the cloud. */
export function CloudBackup() {
  const st = useAsync(() => api<CloudStatus>('cloud.status'), [])
  if (st.loading && !st.data) return <Card title="النسخ الاحتياطي على Google Drive"><Loading /></Card>
  const s = st.data
  if (!s) return <ErrorBox>{st.error}</ErrorBox>
  return (
    <Card
      className="mb-4"
      title={
        <span className="flex items-center gap-2">
          <Cloud className="size-5 text-sky-600" /> النسخ الاحتياطي على Google Drive
          {s.linked ? <Badge tone="green">مربوط{s.email ? ` — ${s.email}` : ''}</Badge> : <Badge>غير مربوط</Badge>}
        </span>
      }
    >
      {!s.configured ? <Setup onDone={st.reload} /> : !s.linked ? <LinkStep status={s} onDone={st.reload} /> : <Linked status={s} onChange={st.reload} />}
    </Card>
  )
}

function Setup({ onDone }: { onDone: () => void }) {
  const [id, setId] = useState('')
  const [secret, setSecret] = useState('')
  const { busy, run } = useAction()
  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
      <div className="text-sm leading-7 text-ink-600">
        <div className="mb-2 font-bold text-ink-800">إعداد لمرة واحدة (حوالي 10 دقائق)</div>
        <ol className="list-decimal space-y-1 pr-5">
          <li>
            افتح{' '}
            <a className="font-semibold text-sky-700 underline" href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noreferrer">
              Google Cloud Console
            </a>{' '}
            بحساب جوجل بتاعك وأنشئ مشروعاً جديداً (مثلاً Almostafa Backup).
          </li>
          <li>
            من <b>APIs &amp; Services ← Library</b> فعّل <b>Google Drive API</b>.
          </li>
          <li>
            من <b>OAuth consent screen</b>: اختر <b>External</b>، اكتب اسم التطبيق وإيميلك، ثم من <b>Audience</b> اضغط <b>Publish app</b> (حتى لا ينتهي الربط بعد 7 أيام).
          </li>
          <li>
            من <b>Credentials ← Create credentials ← OAuth client ID</b> اختر النوع <b>Desktop app</b>.
          </li>
          <li>انسخ <b>Client ID</b> و <b>Client Secret</b> والصقهما هنا.</li>
        </ol>
        <div className="mt-2 text-xs text-ink-400">البرنامج يطلب صلاحية الملفات التي ينشئها هو فقط — لا يمكنه رؤية باقي ملفاتك على درايف. التفاصيل في docs/GOOGLE_DRIVE_SETUP.md</div>
      </div>
      <div className="flex flex-col gap-3">
        <Field label="Client ID">
          <Input dir="ltr" value={id} onChange={(e) => setId(e.target.value)} placeholder="xxxxxxxx.apps.googleusercontent.com" />
        </Field>
        <Field label="Client Secret">
          <Input dir="ltr" type="password" value={secret} onChange={(e) => setSecret(e.target.value)} placeholder="GOCSPX-..." />
        </Field>
        <Button variant="primary" loading={busy} onClick={() => run(async () => (await api('cloud.configure', { clientId: id, clientSecret: secret }), onDone()), 'تم حفظ بيانات جوجل')}>
          حفظ
        </Button>
      </div>
    </div>
  )
}

function LinkStep({ status, onDone }: { status: CloudStatus; onDone: () => void }) {
  const { busy, run } = useAction()
  const [editing, setEditing] = useState(false)
  if (editing) return <Setup onDone={() => (setEditing(false), onDone())} />
  return (
    <div className="flex flex-wrap items-center gap-3">
      <p className="flex-1 text-sm text-ink-600">
        اضغط الزر — سيفتح المتصفح لتسجيل الدخول بحساب جوجل والموافقة. بعد الموافقة ارجع للبرنامج.
        {status.lastError && <span className="block text-red-600">{status.lastError}</span>}
      </p>
      <Button size="sm" variant="ghost" onClick={() => setEditing(true)}>
        تغيير Client ID ({status.clientIdHint})
      </Button>
      <Button variant="primary" loading={busy} icon={<Link2 className="size-4" />} onClick={() => run(async () => (await api('cloud.link'), onDone()), 'تم ربط حساب جوجل')}>
        ربط حساب جوجل
      </Button>
    </div>
  )
}

function Linked({ status, onChange }: { status: CloudStatus; onChange: () => void }) {
  const files = useAsync(() => api<CloudFile[]>('cloud.list'), [])
  const [keep, setKeep] = useState(String(status.keep))
  const { confirm, toast } = useUi()
  const { busy, run } = useAction()

  const restore = async (f: CloudFile) => {
    const ok = await confirm({
      title: 'استعادة نسخة من Google Drive',
      body: (
        <>
          سيتم تنزيل النسخة <b>{when(f.created)}</b> واستبدال كل البيانات الحالية بها.
          <br />
          قبل الاستعادة تؤخذ نسخة أمان تلقائية من البيانات الحالية على الجهاز.
        </>
      ),
      confirmText: 'تنزيل واستعادة',
      danger: true
    })
    if (!ok) return
    const r = await run(() => api('cloud.restore', { id: f.id, name: f.name }))
    if (r !== undefined) {
      toast('تمت الاستعادة من Google Drive بنجاح')
      notifyChanged()
    }
  }

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
        <div className="rounded-lg bg-ink-50 p-3 text-sm">
          <div className="text-xs text-ink-500">آخر رفع</div>
          <div className="mt-1 font-bold">{when(status.lastUpload)}</div>
        </div>
        <label className="flex items-center gap-2 rounded-lg bg-ink-50 p-3 text-sm">
          <input
            type="checkbox"
            checked={status.auto}
            onChange={(e) => run(async () => (await api('cloud.options', { auto: e.target.checked, keep: Number(keep) || 30 }), onChange()))}
          />
          رفع تلقائي يومي
        </label>
        <div className="flex items-end gap-2 rounded-lg bg-ink-50 p-3 text-sm">
          <Field label="الاحتفاظ بآخر (نسخة يومية)" className="flex-1">
            <NumInput value={keep} onChange={(e) => setKeep(e.target.value)} className="h-8" />
          </Field>
          <Button size="sm" onClick={() => run(async () => (await api('cloud.options', { auto: status.auto, keep: Number(keep) || 30 }), onChange()), 'تم الحفظ')}>
            حفظ
          </Button>
        </div>
        <div className="flex items-center justify-end gap-2">
          <Button
            size="sm"
            variant="ghost"
            icon={<Unlink className="size-4" />}
            onClick={async () => {
              if (await confirm({ title: 'إلغاء ربط حساب جوجل', body: 'سيتوقف الرفع التلقائي. النسخ الموجودة على درايف لن تُحذف.', confirmText: 'إلغاء الربط', danger: true }))
                run(async () => (await api('cloud.unlink'), onChange()), 'تم إلغاء الربط')
            }}
          >
            إلغاء الربط
          </Button>
          <Button variant="primary" loading={busy} icon={<CloudUpload className="size-4" />} onClick={() => run(async () => (await api('cloud.upload'), files.reload(), onChange()), 'تم رفع النسخة إلى Google Drive')}>
            رفع نسخة الآن
          </Button>
        </div>
      </div>
      {status.lastError && <Notice tone="warn">آخر محاولة رفع فشلت: {status.lastError}</Notice>}
      <div className="rounded-lg border border-ink-200">
        <div className="flex items-center justify-between border-b border-ink-100 px-3 py-2 text-sm font-semibold">
          النسخ على Google Drive (مجلد "Almostafa System Backups")
          <a className="flex items-center gap-1 text-xs font-normal text-sky-700" href="https://drive.google.com/drive/my-drive" target="_blank" rel="noreferrer">
            فتح درايف <ExternalLink className="size-3" />
          </a>
        </div>
        {files.error ? (
          <div className="p-3">
            <ErrorBox>{files.error}</ErrorBox>
          </div>
        ) : !files.data ? (
          <Loading />
        ) : files.data.length === 0 ? (
          <Empty>لا توجد نسخ على درايف بعد — اضغط "رفع نسخة الآن"</Empty>
        ) : (
          <div className="max-h-72 overflow-y-auto">
            <table className="tbl">
              <thead>
                <tr>
                  <th>التاريخ</th>
                  <th>النوع</th>
                  <th>الحجم</th>
                  <th>الملف</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {files.data.map((f) => (
                  <tr key={f.id}>
                    <td className="num">{when(f.created)}</td>
                    <td>{f.kind === 'AUTO' ? <Badge>يومية تلقائية</Badge> : <Badge tone="navy">يدوية</Badge>}</td>
                    <td className="num text-ink-500">{size(f.size)}</td>
                    <td className="num max-w-[280px] truncate text-xs text-ink-400">{f.name}</td>
                    <td>
                      <Button size="sm" variant="ghost" icon={<CloudDownload className="size-4" />} onClick={() => restore(f)}>
                        استعادة
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
