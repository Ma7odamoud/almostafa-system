import { CustomerInput, CustomerListInput } from '@shared/contracts'
import { cleanMeasurements } from '@shared/measurements'
import type { Customer, Lookup, Paged } from '@shared/types'
import { AppError, type Database, type ParamValue } from '../db/sqlserver'
import { insertRow } from '../sync/context'
import { pageClause } from './common'

const CUSTOMER_SELECT = `
  SELECT c.id, c.name, c.phone, c.notes, c.app_id, c.measurements, c.jacket_notes, c.trouser_notes,
         c.jacket_tailor, c.trouser_tailor, c.shirt_tailor, CONVERT(CHAR(10), c.created_at, 23) AS created_at,
         ISNULL(t.orders, 0) AS orders, ISNULL(t.open_orders, 0) AS open_orders,
         ISNULL(t.total, 0) AS total, ISNULL(t.paid, 0) AS paid, ISNULL(t.remaining, 0) AS remaining, t.last_order
    FROM dbo.customers c
    OUTER APPLY (SELECT COUNT(*) AS orders,
                        SUM(CASE WHEN o.status IN ('PENDING','IN_PROGRESS','COMPLETED') THEN 1 ELSE 0 END) AS open_orders,
                        SUM(CASE WHEN o.status = 'CANCELLED' THEN 0 ELSE o.suit_price END) AS total,
                        SUM(o.paid) AS paid, SUM(o.remaining) AS remaining,
                        CONVERT(CHAR(10), MAX(o2.order_date), 23) AS last_order
                   FROM dbo.v_app_orders o JOIN dbo.tailoring_orders o2 ON o2.id = o.id
                  WHERE o.customer_id = c.id) t`

/** Customers with their measurements (shared with the customers app) and their tailoring totals. */
export class CustomerService {
  constructor(private db: Database) {}

  async list(input: CustomerListInput): Promise<Paged<Customer>> {
    const f = CustomerListInput.parse(input)
    const w = f.search ? 'WHERE c.name LIKE @s OR c.phone LIKE @s' : ''
    const params = { s: f.search ? `%${f.search}%` : null, ...pageClause(f.page, f.pageSize) }
    const [rows, total] = await this.db.multi(
      `${CUSTOMER_SELECT} ${w} ORDER BY c.name OFFSET @off ROWS FETCH NEXT @ps ROWS ONLY;
       SELECT COUNT(*) AS n FROM dbo.customers c ${w};`,
      params
    )
    return { rows: rows as unknown as Customer[], total: (total[0] as { n: number }).n, page: f.page, pageSize: f.pageSize }
  }

  async get(id: number): Promise<Customer> {
    const c = await this.db.one<Customer>(`${CUSTOMER_SELECT} WHERE c.id = @id`, { id })
    if (!c) throw new AppError('العميل غير موجود')
    return c
  }

  /** Short list for pickers (name / phone search). */
  async lookup(search?: string | null): Promise<Lookup[]> {
    return this.db.query<Lookup>(
      `SELECT TOP 50 id, name, phone, notes FROM dbo.customers
        ${search ? 'WHERE name LIKE @s OR phone LIKE @s' : ''} ORDER BY name`,
      { s: search ? `%${search}%` : null }
    )
  }

  /**
   * Add or edit a customer. A field that is not sent keeps its saved value (older screens and operations
   * send only name, phone and notes). A customer from the customers app is found again by its app number.
   */
  async save(input: CustomerInput): Promise<Lookup> {
    const d = CustomerInput.parse(input)
    return this.db.tx(async (q) => {
      let id = d.id ?? null
      if (!id && d.appId) id = (await q.one<{ id: number }>('SELECT id FROM dbo.customers WHERE app_id = @a', { a: d.appId }))?.id ?? null
      const values: Record<string, ParamValue> = { name: d.name, phone: d.phone, notes: d.notes }
      if (d.appId) values.app_id = d.appId
      if (d.measurements !== undefined) {
        const m = cleanMeasurements(d.measurements)
        values.measurements = Object.keys(m).length ? JSON.stringify(m) : null
      }
      for (const [k, col] of [
        ['jacketNotes', 'jacket_notes'],
        ['trouserNotes', 'trouser_notes'],
        ['jacketTailor', 'jacket_tailor'],
        ['trouserTailor', 'trouser_tailor'],
        ['shirtTailor', 'shirt_tailor']
      ] as const) {
        if (d[k] !== undefined) values[col] = d[k] ?? null
      }
      if (id) {
        const cols = Object.keys(values)
        const n = await q.exec(`UPDATE dbo.customers SET ${cols.map((c) => `[${c}] = @${c}`).join(', ')} WHERE id = @id`, { ...values, id })
        if (n === 0) throw new AppError('العميل غير موجود')
      } else {
        id = await insertRow(q, 'customers', values)
      }
      return { id, name: d.name, phone: d.phone }
    })
  }
}
