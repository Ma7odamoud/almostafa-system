import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, Search } from 'lucide-react'
import type { Fabric } from '@shared/types'
import { formatEGP, formatMeters } from '@shared/money'
import { cx } from './ui'

/** Keyboard-friendly searchable fabric selector (search by name, code or type). */
export function FabricPicker({
  fabrics,
  value,
  onChange,
  autoFocus,
  showStock = true
}: {
  fabrics: Fabric[]
  value: number | null
  onChange: (f: Fabric | null) => void
  autoFocus?: boolean
  showStock?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [q, setQ] = useState('')
  const [hi, setHi] = useState(0)
  const box = useRef<HTMLDivElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const selected = fabrics.find((f) => f.id === value) ?? null

  const list = useMemo(() => {
    const s = q.trim().toLowerCase()
    const base = fabrics.filter((f) => !f.is_archived)
    if (!s) return base.slice(0, 60)
    return base.filter((f) => f.name.toLowerCase().includes(s) || f.sku.toLowerCase().includes(s) || (f.type_name ?? '').toLowerCase().includes(s)).slice(0, 60)
  }, [fabrics, q])

  useEffect(() => {
    const h = (e: MouseEvent) => !box.current?.contains(e.target as Node) && setOpen(false)
    document.addEventListener('mousedown', h)
    return () => document.removeEventListener('mousedown', h)
  }, [])

  useEffect(() => setHi(0), [q])

  const choose = (f: Fabric) => {
    onChange(f)
    setOpen(false)
    setQ('')
  }

  return (
    <div ref={box} className="relative">
      <div
        className={cx(
          'flex h-10 w-full items-center gap-2 rounded-lg border bg-white px-3 text-sm transition',
          open ? 'border-navy-600 ring-2 ring-navy-600/15' : 'border-ink-200'
        )}
        onClick={() => {
          setOpen(true)
          setTimeout(() => input.current?.focus(), 0)
        }}
      >
        <Search className="size-4 shrink-0 text-ink-300" />
        <input
          ref={input}
          autoFocus={autoFocus}
          value={open ? q : selected ? `${selected.name} — ${selected.sku}` : ''}
          placeholder="ابحث بالاسم أو الكود..."
          onChange={(e) => {
            setQ(e.target.value)
            setOpen(true)
          }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') {
              setOpen(true)
              e.preventDefault()
              setHi((h) => Math.min(h + 1, list.length - 1))
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              setHi((h) => Math.max(h - 1, 0))
            } else if (e.key === 'Enter' && open && list[hi]) {
              e.preventDefault()
              choose(list[hi])
            } else if (e.key === 'Escape') setOpen(false)
          }}
          className="h-full w-full bg-transparent outline-none placeholder:text-ink-300"
        />
        <ChevronDown className="size-4 shrink-0 text-ink-300" />
      </div>
      {open && (
        <div className="absolute z-30 mt-1 max-h-72 w-full overflow-y-auto rounded-lg border border-ink-200 bg-white py-1 shadow-xl">
          {list.length === 0 && <div className="px-3 py-3 text-sm text-ink-400">لا توجد نتائج</div>}
          {list.map((f, i) => (
            <button
              type="button"
              key={f.id}
              onMouseEnter={() => setHi(i)}
              onClick={() => choose(f)}
              className={cx('flex w-full items-center justify-between gap-3 px-3 py-2 text-right text-sm cursor-pointer', i === hi ? 'bg-navy-600/5' : '')}
            >
              <span className="min-w-0">
                <span className="block truncate font-semibold text-ink-800">{f.name}</span>
                <span className="block text-xs text-ink-400">
                  {f.sku}
                  {f.type_name ? ` · ${f.type_name}` : ''}
                  {f.default_sell_price != null ? ` · ${formatEGP(f.default_sell_price)}/م` : ''}
                </span>
              </span>
              {showStock && (
                <span className={cx('num shrink-0 text-xs font-semibold', f.available_qty <= 0 ? 'text-red-500' : f.is_low ? 'text-amber-600' : 'text-emerald-700')}>
                  {formatMeters(f.available_qty)}
                </span>
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
