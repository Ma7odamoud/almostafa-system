import { useState } from 'react'
import { NavLink, Route, Routes } from 'react-router-dom'
import { BarChart3, DatabaseBackup, History, LayoutDashboard, Package, Scissors, Settings as SettingsIcon, ShoppingBag, Wallet } from 'lucide-react'
import type { AppStatus } from '@shared/types'
import { formatDateAr, today } from '@shared/dates'
import { api, useAsync } from './lib/api'
import { Button, Card, ErrorBox, Field, Input, Loading, cx, useAction } from './components/ui'
import { Dashboard } from './pages/Dashboard'
import { Inventory } from './pages/Inventory'
import { Sales } from './pages/Sales'
import { Tailoring } from './pages/Tailoring'
import { Expenses } from './pages/Expenses'
import { Reports } from './pages/Reports'
import { Transactions } from './pages/Transactions'
import { Backup } from './pages/Backup'
import { Settings } from './pages/Settings'

const NAV = [
  { to: '/', label: 'لوحة التحكم', icon: LayoutDashboard },
  { to: '/inventory', label: 'مخزن الأقمشة', icon: Package },
  { to: '/sales', label: 'مبيعات القماش', icon: ShoppingBag },
  { to: '/tailoring', label: 'طلبات التفصيل', icon: Scissors },
  { to: '/expenses', label: 'المصروفات', icon: Wallet },
  { to: '/reports', label: 'التقارير المالية', icon: BarChart3 },
  { to: '/transactions', label: 'سجل المعاملات', icon: History },
  { to: '/backup', label: 'النسخ الاحتياطي', icon: DatabaseBackup },
  { to: '/settings', label: 'الإعدادات', icon: SettingsIcon }
]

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
          {NAV.map((n) => (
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
            </NavLink>
          ))}
        </nav>
        <div className="border-t border-white/10 px-5 py-4 text-xs text-white/50">
          <div>{formatDateAr(today(), true)}</div>
          <div className="mt-1 flex items-center gap-1.5">
            <span className="size-2 rounded-full bg-emerald-400" />
            <span className="truncate" title={`${s.server} / ${s.database}`}>
              SQL Server · {s.database}
            </span>
          </div>
          <div className="mt-1">آخر نسخة احتياطية: {s.lastBackup ? new Date(s.lastBackup).toLocaleString('ar-EG') : '—'}</div>
        </div>
      </aside>
      <main className="min-w-0 flex-1 overflow-y-auto">
        <div className="mx-auto max-w-[1500px] px-7 py-6">
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/inventory" element={<Inventory />} />
            <Route path="/sales" element={<Sales />} />
            <Route path="/tailoring" element={<Tailoring />} />
            <Route path="/expenses" element={<Expenses />} />
            <Route path="/reports" element={<Reports weekStart={s.weekStart} />} />
            <Route path="/transactions" element={<Transactions />} />
            <Route path="/backup" element={<Backup />} />
            <Route path="/settings" element={<Settings status={s} onReload={status.reload} />} />
          </Routes>
        </div>
      </main>
    </div>
  )
}

function ConnectScreen({ status, onDone }: { status?: AppStatus; onDone: () => void }) {
  const [server, setServer] = useState(status?.server ?? '.\\SQL2025')
  const [database, setDatabase] = useState(status?.database ?? 'AlmostafaStore')
  const { busy, run } = useAction()
  const [err, setErr] = useState<string | null>(status?.error ?? null)
  return (
    <div className="grid h-full place-items-center p-6">
      <Card className="w-full max-w-lg" title="الاتصال بقاعدة البيانات (SQL Server)">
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
    </div>
  )
}
