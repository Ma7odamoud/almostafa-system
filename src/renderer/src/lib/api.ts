import { useCallback, useEffect, useRef, useState } from 'react'

declare global {
  interface Window {
    almostafa: {
      call: (method: string, arg?: unknown) => Promise<{ ok: boolean; data?: unknown; error?: string }>
      onSyncDataChanged?: (fn: () => void) => () => void
    }
  }
}

/**
 * Short-lived read cache (15s) + in-flight request deduplication so switching between screens
 * is instant without repeated SQL Server queries. Any write or `notifyChanged()` immediately
 * clears the entire cache so financial & inventory figures are never stale.
 */
const READ_CACHE_TTL_MS = 15_000
const CACHEABLE_READ = /\.(list|get|summary|series|fabrics|fabricStats|categories|tailoring|inventory|compare|transactions|movements|totals|duplicates)$|^dashboard\.get$/
const NON_MUTATING = /^app\.|^sync\.status$|^sync\.worker$|^clouddb\.(get|check|preview|compare)$|^cloud\.(status|list)$|^health\.check$|^export\.|\.print$/

interface CacheEntry {
  data: unknown
  at: number
  epoch: number
}

const readCache = new Map<string, CacheEntry>()
const inflight = new Map<string, Promise<unknown>>()
let dataEpoch = 0

export function clearReadCache(): void {
  dataEpoch++
  readCache.clear()
  inflight.clear()
}

function cacheKey(method: string, arg?: unknown): string | null {
  if (!CACHEABLE_READ.test(method)) return null
  try {
    return `${method}:${arg === undefined ? '' : JSON.stringify(arg)}`
  } catch {
    return null
  }
}

/** Calls the main process. Throws an Error carrying the (Arabic) message on failure. */
export async function api<T = unknown>(method: string, arg?: unknown): Promise<T> {
  const key = cacheKey(method, arg)
  if (key) {
    const hit = readCache.get(key)
    if (hit && hit.epoch === dataEpoch && Date.now() - hit.at < READ_CACHE_TTL_MS) {
      return hit.data as T
    }
    const existing = inflight.get(key)
    if (existing) return existing as Promise<T>
    const epochAtStart = dataEpoch
    const req = window.almostafa
      .call(method, arg)
      .then((r) => {
        if (!r.ok) throw new Error(r.error ?? 'خطأ غير معروف')
        if (epochAtStart === dataEpoch) {
          readCache.set(key, { data: r.data, at: Date.now(), epoch: epochAtStart })
        }
        return r.data as T
      })
      .finally(() => {
        if (inflight.get(key) === req) inflight.delete(key)
      })
    inflight.set(key, req)
    return req
  }

  const r = await window.almostafa.call(method, arg)
  if (!r.ok) throw new Error(r.error ?? 'خطأ غير معروف')
  if (!NON_MUTATING.test(method)) clearReadCache()
  return r.data as T
}

/** Global "data changed" signal so open screens refresh after any write. */
const listeners = new Set<() => void>()
export function notifyChanged(): void {
  clearReadCache()
  listeners.forEach((l) => l())
}

export function useAsync<T>(
  fn: () => Promise<T>,
  deps: unknown[],
  opts?: { listen?: boolean }
): { data: T | undefined; error: string | null; loading: boolean; reload: () => void } {
  const listen = opts?.listen !== false
  const [data, setData] = useState<T>()
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [tick, setTick] = useState(0)
  const seq = useRef(0)
  const reload = useCallback(() => {
    clearReadCache()
    setTick((t) => t + 1)
  }, [])

  useEffect(() => {
    if (!listen) return
    const onChange = () => setTick((t) => t + 1)
    listeners.add(onChange)
    return () => {
      listeners.delete(onChange)
    }
  }, [listen])

  useEffect(() => {
    const my = ++seq.current
    setLoading(true)
    fn()
      .then((d) => {
        if (my === seq.current) {
          setData(d)
          setError(null)
        }
      })
      .catch((e: Error) => my === seq.current && setError(e.message))
      .finally(() => my === seq.current && setLoading(false))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, tick])

  return { data, error, loading, reload }
}

export function useDebounced<T>(value: T, ms = 250): T {
  const [v, setV] = useState(value)
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms)
    return () => clearTimeout(t)
  }, [value, ms])
  return v
}
