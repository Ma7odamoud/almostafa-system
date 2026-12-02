import type { Queryable } from '../db/sqlserver'
import { insertRow } from '../sync/context'

/** Returns a customer id for optional customer info: reuse by id, then by phone, then by exact name; else create. */
export async function ensureCustomer(
  q: Queryable,
  customerId: number | null | undefined,
  name: string | null | undefined,
  phone: string | null | undefined
): Promise<number | null> {
  if (customerId) return customerId
  if (!name && !phone) return null
  if (phone) {
    const byPhone = await q.one<{ id: number }>('SELECT TOP 1 id FROM dbo.customers WHERE phone = @p ORDER BY id', { p: phone })
    if (byPhone) return byPhone.id
  }
  if (name && !phone) {
    const byName = await q.one<{ id: number }>('SELECT TOP 1 id FROM dbo.customers WHERE name = @n AND phone IS NULL ORDER BY id', { n: name })
    if (byName) return byName.id
  }
  return insertRow(q, 'customers', { name: name || phone || 'عميل', phone: phone ?? null })
}

export function pageClause(page: number, pageSize: number): { off: number; ps: number } {
  return { off: (page - 1) * pageSize, ps: pageSize }
}
