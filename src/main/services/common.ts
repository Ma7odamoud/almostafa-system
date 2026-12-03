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
  // the same name is the same customer (no second copy of a customer)
  const byName = name ? await findByName(q, name) : null
  if (byName) return byName.id
  return insertRow(q, 'customers', { name: name || phone || 'عميل', phone: phone ?? null })
}

export function pageClause(page: number, pageSize: number): { off: number; ps: number } {
  return { off: (page - 1) * pageSize, ps: pageSize }
}

/** A name compared without spaces: «سيف علي خان» and «سيف علي  خان» are the same name. */
export const NAME_KEY_SQL = (col: string) => `REPLACE(REPLACE(LTRIM(RTRIM(${col})), ' ', ''), NCHAR(160), '')`

export function nameKey(name: string): string {
  return name.replace(/[\s\u00a0]+/g, '')
}

/** The customer with exactly this name (spaces ignored), the oldest one if there are several. */
export async function findByName(q: Queryable, name: string, exceptId?: number | null): Promise<{ id: number; name: string } | null> {
  const key = nameKey(name)
  if (!key) return null
  return (await q.one<{ id: number; name: string }>(
    `SELECT TOP 1 id, name FROM dbo.customers WHERE ${NAME_KEY_SQL('name')} = @k AND id <> ISNULL(@x, 0) ORDER BY id`,
    { k: key, x: exceptId ?? null }
  )) ?? null
}
