import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode, type InputHTMLAttributes, type SelectHTMLAttributes, type ButtonHTMLAttributes, type TextareaHTMLAttributes } from 'react'
import { createPortal } from 'react-dom'
import { AlertTriangle, CheckCircle2, ChevronLeft, ChevronRight, Loader2, X, XCircle } from 'lucide-react'
import { formatEGP, formatMeters } from '@shared/money'

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ')

// ---------------------------------------------------------------- buttons
type BtnVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'brand'
export function Button({
  variant = 'secondary',
  size = 'md',
  loading,
  icon,
  className,
  children,
  ...p
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: BtnVariant; size?: 'sm' | 'md'; loading?: boolean; icon?: ReactNode }) {
  const v: Record<BtnVariant, string> = {
    primary: 'bg-navy-600 text-white hover:bg-navy-700 border-navy-600',
    brand: 'bg-brand-500 text-white hover:bg-brand-600 border-brand-500',
    secondary: 'bg-white/85 text-ink-700 hover:bg-white border-ink-200/90',
    ghost: 'bg-transparent text-ink-600 hover:bg-ink-100/80 border-transparent',
    danger: 'bg-white/90 text-red-600 hover:bg-red-50 border-red-200'
  }
  return (
    <button
      {...p}
      disabled={p.disabled || loading}
      className={cx(
        'btn-lux inline-flex items-center justify-center gap-1.5 rounded-full border font-semibold disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer',
        size === 'sm' ? 'h-8 px-3.5 text-[13px]' : 'h-10 px-5 text-sm',
        v[variant],
        className
      )}
    >
      {loading ? <Loader2 className="size-4 animate-spin" /> : icon}
      {children}
    </button>
  )
}

// ---------------------------------------------------------------- form fields
export function Field({ label, hint, error, children, className }: { label: string; hint?: ReactNode; error?: string; children: ReactNode; className?: string }) {
  return (
    <label className={cx('flex flex-col gap-1', className)}>
      <span className="text-[13px] font-semibold text-ink-600">{label}</span>
      {children}
      {error ? <span className="text-xs text-red-600">{error}</span> : hint ? <span className="text-xs text-ink-400">{hint}</span> : null}
    </label>
  )
}

const inputCls =
  'h-10 rounded-lg border border-ink-200 bg-white px-3 text-sm text-ink-800 outline-none transition focus:border-navy-600 focus:ring-2 focus:ring-navy-600/15 disabled:bg-ink-50 disabled:text-ink-400 placeholder:text-ink-300'

/** Full width unless the caller sets its own width (w-40, w-72, ...). */
const hasWidth = (c?: string) => /(^|\s)w-/.test(c ?? '')

export function Input({ className, ...p }: InputHTMLAttributes<HTMLInputElement>) {
  return <input {...p} className={cx(inputCls, !hasWidth(className) && 'w-full', className)} />
}

/** Numeric text input (money / meters) — keeps the raw string, parsed with exact decimal rules on submit. */
export function NumInput({ suffix, className, ...p }: InputHTMLAttributes<HTMLInputElement> & { suffix?: string }) {
  const width = (className ?? '').split(/\s+/).filter((c) => c.startsWith('w-'))
  const rest = (className ?? '').split(/\s+/).filter((c) => !c.startsWith('w-'))
  return (
    <div className={cx('relative', width.length ? width.join(' ') : 'w-full')}>
      <input {...p} inputMode="decimal" dir="ltr" className={cx(inputCls, 'w-full text-left num', suffix && 'pr-12', ...rest)} />
      {suffix && <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs text-ink-400">{suffix}</span>}
    </div>
  )
}

export function Select({ className, children, ...p }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select {...p} className={cx(inputCls, 'pl-8', !hasWidth(className) && 'w-full', className)}>
      {children}
    </select>
  )
}

export function Textarea({ className, ...p }: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...p} className={cx(inputCls, 'w-full h-auto min-h-[70px] py-2', className)} />
}

// ---------------------------------------------------------------- layout pieces
export function Card({ title, actions, children, className, pad = true }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; pad?: boolean }) {
  return (
    <section className={cx('glass-card', className)}>
      {(title || actions) && (
        <header className="flex items-center justify-between gap-3 border-b border-ink-100/80 px-5 py-3.5">
          <h3 className="text-[15px] font-bold text-ink-800">{title}</h3>
          <div className="flex items-center gap-2">{actions}</div>
        </header>
      )}
      <div className={pad ? 'p-5' : 'overflow-x-auto'}>{children}</div>
    </section>
  )
}

export function PageHeader({ title, subtitle, actions }: { title: string; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="mb-5 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-2xl font-bold text-ink-900">{title}</h1>
        {subtitle && <p className="mt-0.5 text-sm text-ink-500">{subtitle}</p>}
      </div>
      <div className="flex flex-wrap items-center gap-2">{actions}</div>
    </div>
  )
}

export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

/** Smoothly counts up a numeric value from 0 to target in ~700ms while preserving exact currency/meter formatting. */
export function AnimatedNumber({ value, format, duration = 700 }: { value: number; format: (n: number) => string; duration?: number }) {
  const [shown, setShown] = useState<number>(() => (prefersReducedMotion() ? value : 0))
  const prevRef = useRef<number>(prefersReducedMotion() ? value : 0)

  useEffect(() => {
    if (prefersReducedMotion()) {
      prevRef.current = value
      setShown(value)
      return
    }
    const from = prevRef.current
    const to = value
    if (from === to) {
      setShown(to)
      return
    }
    let raf = 0
    const start = performance.now()
    const step = (now: number) => {
      const t = Math.min(1, (now - start) / duration)
      const eased = 1 - Math.pow(1 - t, 3)
      const cur = Math.round(from + (to - from) * eased)
      setShown(cur)
      if (t < 1) {
        raf = requestAnimationFrame(step)
      } else {
        prevRef.current = to
        setShown(to)
      }
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [value, duration])

  return <>{format(shown)}</>
}

export function Stat({
  label,
  value,
  sub,
  tone = 'default',
  icon,
  staggerIndex
}: {
  label: string
  value: ReactNode
  sub?: ReactNode
  tone?: 'default' | 'good' | 'bad' | 'brand' | 'navy'
  icon?: ReactNode
  staggerIndex?: number
}) {
  const tones = {
    default: 'text-ink-900',
    good: 'text-emerald-700',
    bad: 'text-red-600',
    brand: 'text-brand-700',
    navy: 'text-navy-600'
  }
  return (
    <div
      className={cx('glass-stat min-w-0 overflow-hidden p-5', staggerIndex !== undefined && 'card-stagger-in')}
      style={staggerIndex !== undefined ? ({ '--stagger': staggerIndex } as React.CSSProperties) : undefined}
    >
      <div className="flex items-start justify-between gap-2 text-[13px] font-semibold text-ink-500">
        <span className="min-w-0 leading-snug">{label}</span>
        {icon && <span className="mt-0.5 shrink-0 text-brand-500/80">{icon}</span>}
      </div>
      <div className={cx('mt-2.5 text-[21px] xl:text-[23px] font-bold leading-tight num text-right break-words', tones[tone])}>{value}</div>
      {sub && <div className="mt-1.5 text-xs leading-relaxed text-ink-400 break-words">{sub}</div>}
    </div>
  )
}

export function Badge({ children, tone = 'gray' }: { children: ReactNode; tone?: 'gray' | 'green' | 'red' | 'amber' | 'blue' | 'navy' | 'brand' }) {
  const t = {
    gray: 'bg-ink-100/90 text-ink-600',
    green: 'bg-emerald-50 text-emerald-700 ring-emerald-600/15',
    red: 'bg-red-50 text-red-700 ring-red-600/15',
    amber: 'bg-amber-50 text-amber-700 ring-amber-600/20',
    blue: 'bg-sky-50 text-sky-700 ring-sky-600/15',
    navy: 'bg-navy-600/10 text-navy-700',
    brand: 'bg-brand-50 text-brand-700 ring-brand-600/20'
  }
  return <span className={cx('inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold ring-1 ring-transparent whitespace-nowrap', t[tone])}>{children}</span>
}

export function Money({ v, colored = false, className }: { v: number | null | undefined; colored?: boolean; className?: string }) {
  const tone = colored && v ? (v > 0 ? 'text-emerald-700' : 'text-red-600') : ''
  return <span className={cx('num', tone, className)}>{formatEGP(v)}</span>
}

export function Meters({ v, className }: { v: number | null | undefined; className?: string }) {
  return <span className={cx('num', className)}>{formatMeters(v)}</span>
}

export function Empty({ children = 'لا توجد بيانات' }: { children?: ReactNode }) {
  return <div className="py-10 text-center text-sm text-ink-400">{children}</div>
}

export function Loading() {
  return (
    <div className="flex items-center justify-center py-10 text-ink-400">
      <Loader2 className="size-5 animate-spin" />
    </div>
  )
}

export function ErrorBox({ children }: { children: ReactNode }) {
  return (
    <div className="flex items-start gap-2 rounded-2xl border border-red-200 bg-red-50/90 p-3.5 text-sm text-red-700">
      <XCircle className="mt-0.5 size-4 shrink-0" />
      <div>{children}</div>
    </div>
  )
}

export function Notice({ children, tone = 'info' }: { children: ReactNode; tone?: 'info' | 'warn' }) {
  return (
    <div className={cx('flex items-start gap-2 rounded-2xl border p-3.5 text-[13px]', tone === 'warn' ? 'border-amber-200 bg-amber-50/90 text-amber-800' : 'border-sky-200 bg-sky-50/90 text-sky-800')}>
      <AlertTriangle className="mt-0.5 size-4 shrink-0" />
      <div>{children}</div>
    </div>
  )
}

export function Tabs<T extends string>({ value, onChange, items }: { value: T; onChange: (v: T) => void; items: { value: T; label: ReactNode }[] }) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const btnRefs = useRef<Record<string, HTMLButtonElement | null>>({})
  const [pill, setPill] = useState<{ left: number; width: number } | null>(null)

  const measure = useCallback(() => {
    const wrap = wrapRef.current
    const el = btnRefs.current[value]
    if (!wrap || !el) return
    const wr = wrap.getBoundingClientRect()
    const er = el.getBoundingClientRect()
    setPill({ left: er.left - wr.left, width: er.width })
  }, [value])

  useEffect(() => {
    measure()
    if (typeof ResizeObserver === 'undefined' || !wrapRef.current) return
    const ro = new ResizeObserver(measure)
    ro.observe(wrapRef.current)
    return () => ro.disconnect()
  }, [measure, items.length])

  return (
    <div ref={wrapRef} className="relative inline-flex rounded-full border border-ink-200/85 bg-white/80 p-1 shadow-[inset_0_1px_2px_rgba(15,26,43,0.04)]">
      {pill && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute top-1 bottom-1 left-0 rounded-full bg-navy-600 shadow-[0_4px_12px_-4px_rgba(15,26,43,0.45)] transition-[transform,width] duration-250 ease-out"
          style={{ width: pill.width, transform: `translateX(${pill.left}px)` }}
        />
      )}
      {items.map((i) => (
        <button
          key={i.value}
          ref={(el) => {
            btnRefs.current[i.value] = el
          }}
          type="button"
          onClick={() => onChange(i.value)}
          className={cx(
            'relative z-10 rounded-full px-4 py-1.5 text-[13px] font-semibold transition-colors duration-200 cursor-pointer',
            value === i.value ? 'text-white' : 'text-ink-500 hover:text-ink-800'
          )}
        >
          {i.label}
        </button>
      ))}
    </div>
  )
}

export function Pagination({ page, pageSize, total, onPage }: { page: number; pageSize: number; total: number; onPage: (p: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize))
  if (total <= pageSize) return <div className="px-4 py-2 text-xs text-ink-400">{total} سجل</div>
  return (
    <div className="flex items-center justify-between px-4 py-2 text-xs text-ink-500">
      <span>
        {total} سجل — صفحة {page} من {pages}
      </span>
      <div className="flex gap-1">
        <Button size="sm" variant="ghost" disabled={page <= 1} onClick={() => onPage(page - 1)} icon={<ChevronRight className="size-4" />}>
          السابق
        </Button>
        <Button size="sm" variant="ghost" disabled={page >= pages} onClick={() => onPage(page + 1)}>
          التالي <ChevronLeft className="size-4" />
        </Button>
      </div>
    </div>
  )
}

// ---------------------------------------------------------------- modal
export function Modal({ open, onClose, title, children, footer, width = 'max-w-2xl' }: { open: boolean; onClose: () => void; title: ReactNode; children: ReactNode; footer?: ReactNode; width?: string }) {
  useEffect(() => {
    if (!open) return
    const h = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', h)
    return () => window.removeEventListener('keydown', h)
  }, [open, onClose])
  if (!open) return null
  const content = (
    <div
      className="modal-backdrop-in fixed inset-0 z-50 flex items-center justify-center bg-ink-900/45 p-4 sm:p-6 backdrop-blur-[4px]"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className={cx('modal-panel-in flex max-h-[90vh] w-full flex-col overflow-hidden rounded-[24px] border border-white/60 bg-white/95 shadow-2xl backdrop-blur-md', width)}>
        <div className="flex shrink-0 items-center justify-between border-b border-ink-100 px-6 py-4">
          <h2 className="text-lg font-bold text-ink-900">{title}</h2>
          <button onClick={onClose} className="rounded-full p-1.5 text-ink-400 transition-colors hover:bg-ink-100 hover:text-ink-700 cursor-pointer" aria-label="إغلاق">
            <X className="size-5" />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">{children}</div>
        {footer && <div className="flex shrink-0 items-center justify-end gap-2 border-t border-ink-100 px-6 py-3.5">{footer}</div>}
      </div>
    </div>
  )
  return typeof document !== 'undefined' ? createPortal(content, document.body) : content
}

// ---------------------------------------------------------------- toasts & confirm
type Toast = { id: number; kind: 'ok' | 'err'; text: string }
type ConfirmReq = { title: string; body: ReactNode; confirmText?: string; danger?: boolean; resolve: (v: boolean) => void }

const UiCtx = createContext<{ toast: (text: string, kind?: 'ok' | 'err') => void; confirm: (o: Omit<ConfirmReq, 'resolve'>) => Promise<boolean> } | null>(null)

export function UiProvider({ children }: { children: ReactNode }) {
  const [toasts, setToasts] = useState<Toast[]>([])
  const [confirmReq, setConfirmReq] = useState<ConfirmReq | null>(null)
  const idRef = useRef(0)
  const toast = useCallback((text: string, kind: 'ok' | 'err' = 'ok') => {
    const id = ++idRef.current
    setToasts((t) => [...t, { id, kind, text }])
    setTimeout(() => setToasts((t) => t.filter((x) => x.id !== id)), kind === 'err' ? 7000 : 3500)
  }, [])
  const confirm = useCallback((o: Omit<ConfirmReq, 'resolve'>) => new Promise<boolean>((resolve) => setConfirmReq({ ...o, resolve })), [])
  const close = (v: boolean) => {
    confirmReq?.resolve(v)
    setConfirmReq(null)
  }
  return (
    <UiCtx.Provider value={{ toast, confirm }}>
      {children}
      <div className="fixed bottom-5 left-5 z-50 flex w-96 flex-col gap-2">
        {toasts.map((t) => (
          <div
            key={t.id}
            className={cx('toast-in flex items-start gap-2 rounded-xl border bg-white p-3 text-sm shadow-lg', t.kind === 'ok' ? 'border-emerald-200 text-emerald-800' : 'border-red-200 text-red-700')}
          >
            {t.kind === 'ok' ? <CheckCircle2 className="mt-0.5 size-4 shrink-0" /> : <XCircle className="mt-0.5 size-4 shrink-0" />}
            <span>{t.text}</span>
          </div>
        ))}
      </div>
      <Modal
        open={!!confirmReq}
        onClose={() => close(false)}
        title={confirmReq?.title}
        width="max-w-md"
        footer={
          <>
            <Button onClick={() => close(false)}>تراجع</Button>
            <Button variant={confirmReq?.danger ? 'danger' : 'primary'} onClick={() => close(true)} autoFocus>
              {confirmReq?.confirmText ?? 'تأكيد'}
            </Button>
          </>
        }
      >
        <div className="text-sm leading-7 text-ink-600">{confirmReq?.body}</div>
      </Modal>
    </UiCtx.Provider>
  )
}

export function useUi() {
  const c = useContext(UiCtx)
  if (!c) throw new Error('UiProvider missing')
  return c
}

/** Wraps an async action with a busy flag and error/success toasts. */
export function useAction() {
  const { toast } = useUi()
  const [busy, setBusy] = useState(false)
  const run = useCallback(
    async <T,>(fn: () => Promise<T>, success?: string): Promise<T | undefined> => {
      setBusy(true)
      try {
        const r = await fn()
        if (success) toast(success)
        return r
      } catch (e) {
        toast((e as Error).message, 'err')
        return undefined
      } finally {
        setBusy(false)
      }
    },
    [toast]
  )
  return { busy, run }
}
