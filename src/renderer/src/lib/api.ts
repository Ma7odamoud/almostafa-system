import { useCallback, useEffect, useRef, useState } from 'react'

declare global {
  interface Window {
    almostafa: { call: (method: string, arg?: unknown) => Promise<{ ok: boolean; data?: unknown; error?: string }> }
  }
}

/** Calls the main process. Throws an Error carrying the (Arabic) message on failure. */
export async function api<T = unknown>(method: string, arg?: unknown): Promise<T> {
  const r = await window.almostafa.call(method, arg)
  if (!r.ok) throw new Error(r.error ?? 'خطأ غير معروف')
  return r.data as T
}

/** Global "data changed" signal so open screens refresh after any write. */
const listeners = new Set<() => void>()
export function notifyChanged(): void {
  listeners.forEach((l) => l())
}

export function useAsync<T>(fn: () => Promise<T>, deps: unknown[]): { data: T | undefined; error: string | null; loading: boolean; reload: () => void } {
  const [data, setData] = useState<T>()
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [tick, setTick] = useState(0)
  const seq = useRef(0)
  const reload = useCallback(() => setTick((t) => t + 1), [])

  useEffect(() => {
    listeners.add(reload)
    return () => {
      listeners.delete(reload)
    }
  }, [reload])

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
