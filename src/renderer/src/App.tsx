import { useEffect, useState } from 'react'
import { NavLink, Route, Routes } from 'react-router-dom'
import { BarChart3, Cloud, Users, GitMerge, DatabaseBackup, Eye, History, LayoutDashboard, Package, Scissors, Settings as SettingsIcon, ShoppingBag, Wallet } from 'lucide-react'
import type { AppStatus } from '@shared/types'
import { formatDateAr, today } from '@shared/dates'
import { api, useAsync } from './lib/api'
import { Button, Card, ErrorBox, Field, Input, Loading, cx, useAction } from './components/ui'
import { Dashboard } from './pages/Dashboard'
import { Inventory } from './pages/Inventory'
import { Sales } from './pages/Sales'
import { Tailoring } from './pages/Tailoring'
import { Customers } from './pages/Customers'
import { Expenses } from './pages/Expenses'
import { Reports } from './pages/Reports'
import { Transactions } from './pages/Transactions'
import { Backup } from './pages/Backup'
import { Settings } from './pages/Settings'
import { CloudDb, CloudLogin, type CloudSettingsView } from './pages/CloudDb'
import { SyncConflicts } from './pages/SyncConflicts'

const NAV = [
  { to: '/', label: 'لوحة التحكم', icon: LayoutDashboard },
  { to: '/inventory', label: 'مخزن الأقمشة', icon: Package },
  { to: '/sales', label: 'مبيعات القماش', icon: ShoppingBag },
  { to: '/tailoring', label: 'طلبات التفصيل', icon: Scissors },
  { to: '/customers', label: 'العملاء', icon: Users },
  { to: '/expenses', label: 'المصروفات', icon: Wallet },
  { to: '/reports', label: 'التقارير المالية', icon: BarChart3 },
  { to: '/transactions', label: 'سجل المعاملات', icon: History },
  { to: '/backup', label: 'النسخ الاحتياطي', icon: DatabaseBackup },
  { to: '/settings', label: 'الإعدادات', icon: SettingsIcon },
  { to: '/cloud-db', label: 'الاتصال بالسحابة', icon: Cloud },
  { to: '/sync-conflicts', label: 'تعارضات المزامنة', icon: GitMerge }
]

interface SyncLineStatus {
  pending: number
  conflict: number
  lastAttemptAt: string | null
  lastError: string | null
}

/** Shop computer: is everything in the cloud? Refreshes every 10 seconds. */
function SyncLine({ initial }: { initial: NonNullable<AppStatus['sync']> }) {
  const [st, setSt] = useState<{ pending: number; conflict: number; online: boolean | null }>(initial)
  useEffect(() => {
    let alive = true
    const tick = () =>
      api<SyncLineStatus | null>('sync.status')
        .then((r) => alive && r && setSt({ pending: r.pending, conflict: r.conflict, online: r.lastAttemptAt ? !r.lastError : null }))
        .catch(() => undefined)
    const t = setInterval(tick, 10_000)
    return () => {
      alive = false
      clearInterval(t)
    }
  }, [])
  const offline = st.online === false
  const text = offline
    ? `أوفلاين — ${st.pending} عمليات مستنية تتبعت`
    : st.pending > 0
      ? `جاري الإرسال — ${st.pending} عمليات مستنية`
      : 'كل حاجة وصلت السحابة'
  return (
    <div className="mt-2">
      <NavLink to="/cloud-db" className="flex items-center gap-1.5 rounded-md hover:text-white">
        <span className={cx('size-2 rounded-full', offline ? 'bg-amber-400' : st.pending > 0 ? 'bg-sky-400' : 'bg-emerald-400')} />
        <span>{text}</span>
      </NavLink>
      {st.conflict > 0 && (
        <NavLink to="/sync-conflicts" className="mt-1 flex items-center gap-1.5 font-semibold text-red-300">
          <span className="grid min-w-5 place-items-center rounded-full bg-red-500 px-1 text-[11px] text-white">{st.conflict}</span>
          تعارضات محتاجة قرارك
        </NavLink>
      )}
    </div>
  )
}

/** Screens that belong to the shop computer only (its own SQL Server). */
const SHOP_ONLY = new Set(['/backup'])

export function App() {
  const status = useAsync(() => api<AppStatus>('app.status'), [])
  if (status.loading && !status.data) return <Loading />
  if (!status.data?.connected) return <ConnectScreen status={status.data} onDone={status.reload} />
  const s = status.data
  return (
    <div className="flex h-full">
      <aside className="flex w-60 shrink-0 flex-col bg-navy-900 text-white">
        <div className="flex items-center gap-3 px-5 pb-5 pt-6">
          <div className="grid size-10 place-items-center rounded-xl bg-brand-500 text-navy-900">
            <Scissors className="size-5" />
          </div>
          <div className="min-w-0">
            <div className="truncate text-[15px] font-bold">{s.shopName}</div>
            <div className="text-xs text-white/50">إدارة الأقمشة والتفصيل</div>
          </div>
        </div>
        <nav className="flex flex-1 flex-col gap-0.5 px-3">
          {NAV.filter((n) => (s.mode === 'local' || !SHOP_ONLY.has(n.to)) && (n.to !== '/sync-conflicts' || s.mode === 'cloud' || !!s.sync)).map((n) => (
            <NavLink
              key={n.to}
              to={n.to}
              end={n.to === '/'}
              className={({ isActive }) =>
                cx(
                  'flex items-center gap-3 rounded-lg px-3 py-2.5 text-[14px] font-semibold transition-colors',
                  isActive ? 'bg-white/10 text-white shadow-[inset_-3px_0_0_var(--color-brand-500)]' : 'text-white/60 hover:bg-white/5 hover:text-white'
                )
              }
            >
              <n.icon className="size-[18px]" />
              {n.label}
              {n.to === '/sync-conflicts' && !!s.sync?.conflict && (
                <span className="ms-auto grid min-w-5 place-items-center rounded-full bg-red-500 px-1 text-[11px] text-white">{s.sync.conflict}</span>
              )}
            </NavLink>
          ))}
        </nav>
        <div className="border-t border-white/10 px-5 py-4 text-xs text-white/50">
          <div>{formatDateAr(today(), true)}</div>
          <div className="mt-1 flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-emerald-400" />
            <span className="truncate" title={`${s.server} / ${s.database}`}>
              {s.mode === 'cloud' ? 'السحابة' : 'قاعدة المحل'} · {s.database}
            </span>
          </div>
          {s.mode === 'local' && <div className="mt-1">آخر نسخة احتياطية: {s.lastBackup ? new Date(s.lastBackup).toLocaleString('ar-EG') : '—'}</div>}
          {s.sync && <SyncLine initial={s.sync} />}
        </div>
      </aside>
      <main className="min-w-0 flex-1 overflow-y-auto">
        {s.viewOnly && (
          <div className="flex items-center gap-2 border-b border-amber-200 bg-amber-50 px-7 py-2 text-[13px] font-semibold text-amber-800">
            <Eye className="size-4" />
            جهاز البيت — للعرض بس. الأرقام دي من السحابة، وبتتحدث مع كل رفع من جهاز المحل. التسجيل من جهاز المحل.
          </div>
        )}
        <div className="mx-auto max-w-[1500px] px-7 py-6">
          <Routes>
            <Route path="/" element={<Dashboard weekStart={s.weekStart} />} />
            <Route path="/inventory" element={<Inventory />} />
            <Route path="/sales" element={<Sales />} />
            <Route path="/tailoring" element={<Tailoring />} />
            <Route path="/customers" element={<Customers />} />
            <Route path="/expenses" element={<Expenses />} />
            <Route path="/reports" element={<Reports weekStart={s.weekStart} />} />
            <Route path="/transactions" element={<Transactions />} />
            <Route path="/backup" element={<Backup />} />
            <Route path="/settings" element={<Settings status={s} onReload={status.reload} />} />
            <Route path="/cloud-db" element={<CloudDb status={s} onReload={status.reload} />} />
            <Route path="/sync-conflicts" element={<SyncConflicts status={s} />} />
          </Routes>
        </div>
      </main>
    </div>
  )
}

function ConnectScreen({ status, onDone }: { status?: AppStatus; onDone: () => void }) {
  const [server, setServer] = useState(status?.mode === 'cloud' ? '.\\SQL2025' : (status?.server ?? '.\\SQL2025'))
  const [database, setDatabase] = useState(status?.mode === 'cloud' ? 'AlmostafaStore' : (status?.database ?? 'AlmostafaStore'))
  const { busy, run } = useAction()
  const [err, setErr] = useState<string | null>(status?.error ?? null)
  const [homeSetup, setHomeSetup] = useState(false)
  const cloud = useAsync(() => api<CloudSettingsView>('clouddb.get'), [])

  const setMode = (mode: 'local' | 'cloud') =>
    run(async () => {
      const s = await api<AppStatus>('clouddb.setMode', { mode })
      if (s.connected) onDone()
      else setErr(s.error)
    })

  if (status?.mode === 'cloud')
    return (
      <div className="grid h-full place-items-center p-6">
        <Card className="w-full max-w-lg" title="مفيش اتصال بالسحابة">
          <div className="flex flex-col gap-4">
            <p className="text-sm leading-7 text-ink-500">الجهاز ده متظبط إنه يفتح السحابة مباشرة (جهاز البيت). اتأكد إن النت شغال وجرب تاني.</p>
            {err && <ErrorBox>{err}</ErrorBox>}
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" loading={busy} onClick={() => setMode('cloud')}>
                جرب تاني
              </Button>
              <Button onClick={() => setHomeSetup((v) => !v)}>تعديل بيانات الدخول</Button>
              <Button variant="ghost" onClick={() => setMode('local')}>
                رجوع لقاعدة الجهاز
              </Button>
            </div>
            {homeSetup && cloud.data && <CloudLogin view={cloud.data} onSaved={cloud.reload} />}
          </div>
        </Card>
      </div>
    )

  return (
    <div className="grid h-full place-items-center p-6">
      <div className="flex w-full max-w-lg flex-col gap-4">
        <Card title="الاتصال بقاعدة البيانات (SQL Server)">
          <div className="flex flex-col gap-4">
            <p className="text-sm text-ink-500">تعذر الاتصال بخادم قاعدة البيانات. تأكد أن خدمة SQL Server تعمل ثم أدخل اسم الخادم.</p>
            {err && <ErrorBox>{err}</ErrorBox>}
            <Field label="اسم الخادم" hint="مثال: .\SQL2025 أو .\SQLEXPRESS">
              <Input dir="ltr" value={server} onChange={(e) => setServer(e.target.value)} />
            </Field>
            <Field label="اسم قاعدة البيانات" hint="تُنشأ تلقائياً إذا لم تكن موجودة">
              <Input dir="ltr" value={database} onChange={(e) => setDatabase(e.target.value)} />
            </Field>
            <Button
              variant="primary"
              loading={busy}
              onClick={() =>
                run(async () => {
                  const s = await api<AppStatus>('app.reconnect', { server, database })
                  if (s.connected) onDone()
                  else setErr(s.error)
                })
              }
            >
              اتصال
            </Button>
          </div>
        </Card>
        {cloud.data && !cloud.data.demo && (
          <Card title="جهاز البيت؟">
            <div className="flex flex-col gap-3">
              <p className="text-sm leading-7 text-ink-500">لو الجهاز ده جهاز البيت ومفيش عليه قاعدة بيانات، اكتب بيانات الدخول للسحابة واحفظها، وبعدين افتح السحابة.</p>
              {homeSetup ? (
                <>
                  <CloudLogin view={cloud.data} onSaved={cloud.reload} />
                  <Button variant="primary" loading={busy} disabled={!(cloud.data.server && cloud.data.hasPassword)} onClick={() => setMode('cloud')}>
                    افتح السحابة (للعرض)
                  </Button>
                </>
              ) : (
                <Button onClick={() => setHomeSetup(true)}>إعداد جهاز البيت</Button>
              )}
            </div>
          </Card>
        )}
      </div>
    </div>
  )
}
