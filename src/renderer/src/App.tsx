import { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { NavLink, Route, Routes, useLocation } from 'react-router-dom'
import { BarChart3, Cloud, Users, GitMerge, DatabaseBackup, Eye, History, LayoutDashboard, Package, Scissors, Settings as SettingsIcon, ShoppingBag, TrendingUp, Wallet } from 'lucide-react'
import type { AppStatus } from '@shared/types'
import { formatDateAr, today } from '@shared/dates'
import logoImg from './assets/logo.png'
import { api, notifyChanged, useAsync } from './lib/api'
import { Button, Card, ErrorBox, Field, Input, Loading, cx, prefersReducedMotion, useAction } from './components/ui'
import { Dashboard } from './pages/Dashboard'
import type { CloudSettingsView } from './pages/CloudDb'

const Inventory = lazy(() => import('./pages/Inventory').then((m) => ({ default: m.Inventory })))
const Sales = lazy(() => import('./pages/Sales').then((m) => ({ default: m.Sales })))
const Tailoring = lazy(() => import('./pages/Tailoring').then((m) => ({ default: m.Tailoring })))
const Customers = lazy(() => import('./pages/Customers').then((m) => ({ default: m.Customers })))
const Expenses = lazy(() => import('./pages/Expenses').then((m) => ({ default: m.Expenses })))
const Reports = lazy(() => import('./pages/Reports').then((m) => ({ default: m.Reports })))
const Statistics = lazy(() => import('./pages/Statistics').then((m) => ({ default: m.Statistics })))
const Transactions = lazy(() => import('./pages/Transactions').then((m) => ({ default: m.Transactions })))
const Backup = lazy(() => import('./pages/Backup').then((m) => ({ default: m.Backup })))
const Settings = lazy(() => import('./pages/Settings').then((m) => ({ default: m.Settings })))
const CloudDb = lazy(() => import('./pages/CloudDb').then((m) => ({ default: m.CloudDb })))
const CloudLogin = lazy(() => import('./pages/CloudDb').then((m) => ({ default: m.CloudLogin })))
const SyncConflicts = lazy(() => import('./pages/SyncConflicts').then((m) => ({ default: m.SyncConflicts })))

const NAV = [
  { to: '/', label: 'لوحة التحكم', icon: LayoutDashboard },
  { to: '/inventory', label: 'مخزن الأقمشة', icon: Package },
  { to: '/sales', label: 'مبيعات القماش', icon: ShoppingBag },
  { to: '/tailoring', label: 'طلبات التفصيل', icon: Scissors },
  { to: '/customers', label: 'العملاء', icon: Users },
  { to: '/expenses', label: 'المصروفات', icon: Wallet },
  { to: '/reports', label: 'التقارير المالية', icon: BarChart3 },
  { to: '/statistics', label: 'الإحصائيات', icon: TrendingUp },
  { to: '/transactions', label: 'سجل المعاملات', icon: History },
  { to: '/backup', label: 'النسخ الاحتياطي', icon: DatabaseBackup },
  { to: '/settings', label: 'الإعدادات', icon: SettingsIcon },
  { to: '/cloud-db', label: 'الاتصال بالسحابة', icon: Cloud },
  { to: '/sync-conflicts', label: 'تعارضات المزامنة', icon: GitMerge }
]

interface SyncLineStatus {
  pending: number
  conflict: number
  lastDataChangeAt: string | null
  lastAttemptAt: string | null
  lastError: string | null
}

/** Shop computer: is everything in the cloud? Refreshes every 10 seconds. */
function SyncLine({ initial }: { initial: NonNullable<AppStatus['sync']> }) {
  const [st, setSt] = useState<{ pending: number; conflict: number; online: boolean | null }>(initial)
  const lastChangeRef = useRef<string | null>(null)
  useEffect(() => {
    let alive = true
    const tick = () =>
      api<SyncLineStatus | null>('sync.status')
        .then((r) => {
          if (!alive || !r) return
          if (r.lastDataChangeAt && r.lastDataChangeAt !== lastChangeRef.current) {
            if (lastChangeRef.current !== null) notifyChanged()
            lastChangeRef.current = r.lastDataChangeAt
          }
          setSt({ pending: r.pending, conflict: r.conflict, online: r.lastAttemptAt ? !r.lastError : null })
        })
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

/** Short luxury splash screen shown on startup (under 1.3s once ready, skipped when reduce-motion is enabled). */
function SplashScreen({ fading }: { fading: boolean }) {
  return (
    <div className={cx('splash-screen fixed inset-0 z-50 flex flex-col items-center justify-center gap-5 select-none', fading ? 'pointer-events-none opacity-0' : 'opacity-100')}>
      <div className="splash-logo-in flex flex-col items-center gap-4">
        <img src={logoImg} alt="المصطفى" className="h-auto w-56 max-w-[60vw] object-contain drop-shadow-[0_12px_28px_rgba(195,154,63,0.28)]" />
        <div className="h-[1px] w-28 bg-gradient-to-r from-transparent via-brand-500/70 to-transparent" />
        <div className="text-xs font-medium tracking-wide text-white/60">نظام إدارة الأقمشة والتفصيل</div>
      </div>
    </div>
  )
}

/** Screens that belong to the shop computer only (its own SQL Server). */
const SHOP_ONLY = new Set(['/backup'])

export function App() {
  const status = useAsync(() => api<AppStatus>('app.status'), [], { listen: false })
  const location = useLocation()
  const navRef = useRef<HTMLElement>(null)
  const itemRefs = useRef<Record<string, HTMLAnchorElement | null>>({})
  const [indicator, setIndicator] = useState<{ top: number; height: number } | null>(null)
  const [splashMinDone, setSplashMinDone] = useState(() => prefersReducedMotion())
  const [splashVisible, setSplashVisible] = useState(() => !prefersReducedMotion())
  const [splashFading, setSplashFading] = useState(false)

  useEffect(() => {
    const off = window.almostafa?.onSyncDataChanged?.(() => notifyChanged())
    return () => off?.()
  }, [])

  useEffect(() => {
    if (prefersReducedMotion()) return
    const t = setTimeout(() => setSplashMinDone(true), 850)
    return () => clearTimeout(t)
  }, [])

  const ready = !(status.loading && !status.data)
  useEffect(() => {
    if (!splashVisible || !splashMinDone || !ready) return
    setSplashFading(true)
    const t = setTimeout(() => setSplashVisible(false), 280)
    return () => clearTimeout(t)
  }, [splashVisible, splashMinDone, ready])

  const measureNav = useCallback(() => {
    const nav = navRef.current
    const el = itemRefs.current[location.pathname]
    if (!nav || !el) return
    setIndicator({ top: el.offsetTop, height: el.offsetHeight })
  }, [location.pathname])

  useLayoutEffect(() => {
    measureNav()
  }, [measureNav, status.data?.connected, status.data?.mode])

  if (!ready) return <SplashScreen fading={false} />
  if (!status.data?.connected) {
    return (
      <>
        {splashVisible && <SplashScreen fading={splashFading} />}
        <ConnectScreen status={status.data} onDone={status.reload} />
      </>
    )
  }
  const s = status.data
  const navItems = NAV.filter((n) => (s.mode === 'local' || !SHOP_ONLY.has(n.to)) && (n.to !== '/sync-conflicts' || s.mode === 'cloud' || !!s.sync))
  return (
    <div className="flex h-full">
      {splashVisible && <SplashScreen fading={splashFading} />}
      <aside className="sidebar-navy flex w-64 shrink-0 flex-col text-white">
        <div className="flex flex-col items-center px-5 pb-4 pt-5">
          <img src={logoImg} alt={s.shopName} className="h-auto w-36 object-contain drop-shadow-[0_6px_16px_rgba(195,154,63,0.22)]" />
          <div className="mt-2.5 h-[1px] w-24 bg-gradient-to-r from-transparent via-brand-500/50 to-transparent" />
          <div className="mt-1.5 text-[11px] font-medium text-white/55">إدارة الأقمشة والتفصيل</div>
        </div>
        <nav ref={navRef} className="relative flex flex-1 flex-col gap-0.5 overflow-y-auto px-3">
          {indicator && (
            <span
              aria-hidden="true"
              className="sidebar-active-pill pointer-events-none absolute inset-x-3 top-0 rounded-xl"
              style={{ height: indicator.height, transform: `translateY(${indicator.top}px)` }}
            />
          )}
          {navItems.map((n) => (
            <NavLink
              key={n.to}
              ref={(el) => {
                itemRefs.current[n.to] = el
              }}
              to={n.to}
              end={n.to === '/'}
              className={({ isActive }) =>
                cx(
                  'relative z-10 flex items-center gap-3 rounded-xl px-3.5 py-2.5 text-[14px] font-semibold transition-colors duration-200',
                  isActive ? 'text-white' : 'text-white/65 hover:bg-white/5 hover:text-white'
                )
              }
            >
              <n.icon className="size-[18px] shrink-0" />
              {n.label}
              {n.to === '/sync-conflicts' && !!s.sync?.conflict && (
                <span className="ms-auto grid min-w-5 place-items-center rounded-full bg-red-500 px-1 text-[11px] text-white">{s.sync.conflict}</span>
              )}
            </NavLink>
          ))}
        </nav>
        <div className="border-t border-white/10 px-5 py-4 text-xs text-white/55">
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
          <div className="flex items-center gap-2 border-b border-amber-200 bg-amber-50/90 px-7 py-2 text-[13px] font-semibold text-amber-800 backdrop-blur-sm">
            <Eye className="size-4" />
            جهاز البيت — للعرض بس. الأرقام دي من السحابة، وبتتحدث مع كل رفع من جهاز المحل. التسجيل من جهاز المحل.
          </div>
        )}
        <div key={location.pathname} className="page-enter mx-auto max-w-[1500px] px-7 py-6">
          <Suspense fallback={<Loading />}>
            <Routes>
              <Route path="/" element={<Dashboard weekStart={s.weekStart} />} />
              <Route path="/inventory" element={<Inventory />} />
              <Route path="/sales" element={<Sales />} />
              <Route path="/tailoring" element={<Tailoring />} />
              <Route path="/customers" element={<Customers />} />
              <Route path="/expenses" element={<Expenses />} />
              <Route path="/reports" element={<Reports weekStart={s.weekStart} />} />
              <Route path="/statistics" element={<Statistics />} />
              <Route path="/transactions" element={<Transactions />} />
              <Route path="/backup" element={<Backup />} />
              <Route path="/settings" element={<Settings status={s} onReload={status.reload} />} />
              <Route path="/cloud-db" element={<CloudDb status={s} onReload={status.reload} />} />
              <Route path="/sync-conflicts" element={<SyncConflicts status={s} />} />
            </Routes>
          </Suspense>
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
            {homeSetup && cloud.data && (
              <Suspense fallback={<Loading />}>
                <CloudLogin view={cloud.data} onSaved={cloud.reload} />
              </Suspense>
            )}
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
                  <Suspense fallback={<Loading />}>
                    <CloudLogin view={cloud.data} onSaved={cloud.reload} />
                  </Suspense>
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
