import { useState } from 'react'
import { DatabaseBackup, FolderOpen, HardDriveDownload, RotateCcw, ShieldCheck } from 'lucide-react'
import type { AppStatus, BackupInfo, HealthReport } from '@shared/types'
import { api, notifyChanged, useAsync } from '../lib/api'
import { Badge, Button, Card, Empty, ErrorBox, Field, Input, Loading, Notice, PageHeader, useAction, useUi } from '../components/ui'
import { CloudBackup } from './CloudBackup'

const KIND: Record<BackupInfo['kind'], { label: string; tone: 'gray' | 'navy' | 'amber' | 'blue' }> = {
  AUTO: { label: 'تلقائية', tone: 'gray' },
  MANUAL: { label: 'يدوية', tone: 'navy' },
  SAFETY: { label: 'قبل الاستعادة', tone: 'amber' },
  IMPORTED: { label: 'مستوردة', tone: 'blue' }
}

const size = (b: number) => (b > 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.ceil(b / 1024)} KB`)

export function Backup() {
  const status = useAsync(() => api<AppStatus>('app.status'), [])
  const list = useAsync(() => api<BackupInfo[]>('backup.list'), [])
  const [health, setHealth] = useState<HealthReport | null>(null)
  const { confirm, toast } = useUi()
  const { busy, run } = useAction()

  const restore = async (path?: string, label?: string) => {
    const ok = await confirm({
      title: 'استعادة نسخة احتياطية',
      body: (
        <>
          سيتم استبدال كل البيانات الحالية بالبيانات الموجودة في النسخة {label ? <b>{label}</b> : 'المختارة'}.<br />
          قبل الاستعادة سيتم أخذ نسخة أمان تلقائية من البيانات الحالية حتى يمكن الرجوع إليها.
        </>
      ),
      confirmText: 'استعادة',
      danger: true
    })
    if (!ok) return
    const r = await run(() => api<{ safetyBackup: string } | null>('backup.restore', path))
    if (r) {
      toast('تمت الاستعادة بنجاح')
      notifyChanged()
      list.reload()
      setHealth(await api<HealthReport>('health.check', false))
    }
  }

  return (
    <>
      <PageHeader
        title="النسخ الاحتياطي والاستعادة"
        subtitle="نسخ SQL Server كاملة ومُتحقق منها (CHECKSUM)"
        actions={
          <>
            <Button icon={<FolderOpen className="size-4" />} onClick={() => api('backup.openFolder')}>
              فتح المجلد
            </Button>
            <Button icon={<RotateCcw className="size-4" />} onClick={() => restore()}>
              استعادة من ملف...
            </Button>
            <Button variant="primary" loading={busy} icon={<DatabaseBackup className="size-4" />} onClick={() => run(async () => (await api('backup.create'), list.reload()), 'تم إنشاء النسخة الاحتياطية')}>
              نسخة احتياطية الآن
            </Button>
          </>
        }
      />
      <CloudBackup />
      <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
        <Card title="النسخ المحفوظة" className="xl:col-span-2" pad={false}>
          {list.error && <ErrorBox>{list.error}</ErrorBox>}
          {list.loading && !list.data ? (
            <Loading />
          ) : !list.data?.length ? (
            <Empty>لا توجد نسخ بعد</Empty>
          ) : (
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
                {list.data.map((b) => (
                  <tr key={b.file}>
                    <td className="num">{new Date(b.created).toLocaleString('ar-EG')}</td>
                    <td>
                      <Badge tone={KIND[b.kind].tone}>{KIND[b.kind].label}</Badge>
                    </td>
                    <td className="num text-ink-500">{size(b.size)}</td>
                    <td className="num max-w-[280px] truncate text-xs text-ink-400" title={b.path}>
                      {b.file}
                    </td>
                    <td>
                      <Button size="sm" variant="ghost" icon={<HardDriveDownload className="size-4" />} onClick={() => restore(b.path, new Date(b.created).toLocaleString('ar-EG'))}>
                        استعادة
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
        <div className="flex flex-col gap-4">
          <Card title="فحص سلامة البيانات">
            <p className="mb-3 text-sm text-ink-500">يتحقق أن أرصدة المخزون تطابق دفتر الحركات، وأن كل طلب تفصيل محسوب مرة واحدة، وأن كل فاتورة تطابق بنودها.</p>
            <Button icon={<ShieldCheck className="size-4" />} loading={busy} onClick={() => run(async () => setHealth(await api<HealthReport>('health.check', true)))}>
              فحص الآن
            </Button>
            {health && (
              <div className="mt-3">
                {health.ok ? (
                  <div className="rounded-lg border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
                    البيانات سليمة ومتطابقة — {health.stats.fabrics} صنف، {health.stats.movements} حركة مخزون، {health.stats.sales} فاتورة، {health.stats.orders} طلب تفصيل، {health.stats.expenses} مصروف.
                  </div>
                ) : (
                  health.issues.map((i, k) => (
                    <ErrorBox key={k}>{i.message}</ErrorBox>
                  ))
                )}
              </div>
            )}
          </Card>
          {status.data && <BackupSettings status={status.data} onSaved={status.reload} />}
        </div>
      </div>
    </>
  )
}

function BackupSettings({ status, onSaved }: { status: AppStatus; onSaved: () => void }) {
  const [mirror, setMirror] = useState(status.mirrorDir ?? '')
  const { busy, run } = useAction()
  return (
    <Card title="إعدادات النسخ">
      <div className="flex flex-col gap-3 text-sm">
        <Notice>
          نسخة تلقائية عند فتح البرنامج (إن مر 12 ساعة)، وكل 4 ساعات عند وجود تعديلات، وعند الإغلاق. يُحتفظ بآخر 30 نسخة تلقائية، أما النسخ اليدوية فلا تُحذف.
        </Notice>
        <Field label="مجلد النسخ الأساسي">
          <Input dir="ltr" disabled value={status.backupDir} />
        </Field>
        <Field label="نسخة إضافية في مجلد آخر (فلاشة / مجلد Google Drive)" hint="يُنسخ إليه كل ملف نسخة احتياطية تلقائياً">
          <div className="flex gap-1">
            <Input dir="ltr" value={mirror} onChange={(e) => setMirror(e.target.value)} placeholder="D:\Backups" />
            <Button
              onClick={async () => {
                const p = await api<string | null>('app.chooseFolder')
                if (p) setMirror(p)
              }}
            >
              اختيار
            </Button>
          </div>
        </Field>
        <Button variant="primary" loading={busy} onClick={() => run(async () => (await api('backup.setDirs', { mirrorDir: mirror || null }), onSaved()), 'تم الحفظ')}>
          حفظ
        </Button>
      </div>
    </Card>
  )
}
