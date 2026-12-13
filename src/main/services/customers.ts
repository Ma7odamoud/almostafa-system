import { CustomerInput, CustomerListInput, CustomerMergeInput, CustomerRemoveInput } from '@shared/contracts'
import { cleanMeasurements, parseMeasurements } from '@shared/measurements'
import type { Customer, CustomerDuplicateGroup, CustomerRemoveResult, Lookup, Paged } from '@shared/types'
import { audit } from '../accounting/stock'
import { AppError, type Database, type ParamValue } from '../db/sqlserver'
import { insertRow } from '../sync/context'
import { NAME_KEY_SQL, findByName, nameKey, pageClause } from './common'

const CUSTOMER_SELECT = `
  SELECT c.id, c.name, c.phone, c.notes, c.app_id, c.measurements, c.jacket_notes, c.trouser_notes,
         c.jacket_tailor, c.trouser_tailor, c.shirt_tailor, CONVERT(CHAR(10), c.created_at, 23) AS created_at,
         ISNULL(t.orders, 0) AS orders, ISNULL(t.open_orders, 0) AS open_orders,
         ISNULL(t.total, 0) AS total, ISNULL(t.paid, 0) AS paid, ISNULL(t.remaining, 0) AS remaining, t.last_order
    FROM dbo.customers c
    OUTER APPLY (SELECT COUNT(*) AS orders,
                        SUM(CASE WHEN o.status IN ('PENDING','IN_PROGRESS','COMPLETED') THEN 1 ELSE 0 END) AS open_orders,
                        SUM(CASE WHEN o.status = 'CANCELLED' THEN 0
                                 WHEN o.status IN ('COMPLETED','DELIVERED') THEN (o.paid + o.remaining)
                                 ELSE o.suit_price END) AS total,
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
      // no two customers with the same name: a screen of the system is refused with a clear message
      // (the customers app is linked to the existing customer before it gets here)
      if (!d.appId) {
        const before = id ? await q.one<{ name: string }>('SELECT name FROM dbo.customers WHERE id = @id', { id }) : null
        if (!before || nameKey(before.name) !== nameKey(d.name)) {
          const same = await findByName(q, d.name, id)
          if (same) throw new AppError(`فيه عميل متسجل بالاسم ده: «${same.name}». افتحه من قائمة العملاء، أو فرّق الاسم (مثلاً زوّد اسم الأب أو المنطقة).`)
        }
      }
      const existing = id
        ? await q.one<{ measurements: string | null; jacket_notes: string | null; trouser_notes: string | null; jacket_tailor: string | null; trouser_tailor: string | null; shirt_tailor: string | null }>(
            'SELECT measurements, jacket_notes, trouser_notes, jacket_tailor, trouser_tailor, shirt_tailor FROM dbo.customers WHERE id = @id',
            { id }
          )
        : null
      const values: Record<string, ParamValue> = { name: d.name, phone: d.phone, notes: d.notes }
      if (d.appId) values.app_id = d.appId
      if (d.measurements !== undefined) {
        const incoming = cleanMeasurements(d.measurements)
        if (d.appId && existing?.measurements) {
          // From the customers app: merge non-empty measurements so an order or partial update never wipes saved measurements
          const merged = { ...parseMeasurements(existing.measurements), ...incoming }
          values.measurements = Object.keys(merged).length ? JSON.stringify(merged) : null
        } else {
          values.measurements = Object.keys(incoming).length ? JSON.stringify(incoming) : null
        }
      }
      for (const [k, col] of [
        ['jacketNotes', 'jacket_notes'],
        ['trouserNotes', 'trouser_notes'],
        ['jacketTailor', 'jacket_tailor'],
        ['trouserTailor', 'trouser_tailor'],
        ['shirtTailor', 'shirt_tailor']
      ] as const) {
        if (d[k] !== undefined) {
          const val = d[k] ?? null
          if (d.appId && !val && existing && existing[col]) continue
          values[col] = val
        }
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

  /**
   * Deletes customers (one or many, for duplicates). A customer with sales invoices or tailoring orders is
   * kept, because those documents are never deleted; the others are deleted for good.
   */
  async remove(input: CustomerRemoveInput): Promise<CustomerRemoveResult> {
    const { ids } = CustomerRemoveInput.parse(input)
    return this.db.tx(async (q) => {
      const out: CustomerRemoveResult = { deleted: [], kept: [] }
      for (const id of [...new Set(ids)]) {
        const c = await q.one<{ name: string; phone: string | null; app_id: number | null; sales: number; open_orders: number; unpaid_orders: number; total_orders: number }>(
          `SELECT c.name, c.phone, c.app_id,
                  (SELECT COUNT(*) FROM dbo.sales WHERE customer_id = c.id) AS sales,
                  (SELECT COUNT(*) FROM dbo.v_app_orders WHERE customer_id = c.id AND status IN ('PENDING', 'IN_PROGRESS')) AS open_orders,
                  (SELECT COUNT(*) FROM dbo.v_app_orders WHERE customer_id = c.id AND status <> 'CANCELLED' AND remaining > 0) AS unpaid_orders,
                  (SELECT COUNT(*) FROM dbo.tailoring_orders WHERE customer_id = c.id) AS total_orders
             FROM dbo.customers c WITH (UPDLOCK, HOLDLOCK) WHERE c.id = @id`,
          { id }
        )
        if (!c) continue
        if (c.open_orders || c.unpaid_orders) {
          const why = [
            c.open_orders ? `${c.open_orders} طلب تفصيل مفتوح` : '',
            !c.open_orders && c.unpaid_orders ? `${c.unpaid_orders} طلب تفصيل عليه باقي` : ''
          ]
            .filter(Boolean)
            .join(' و')
          out.kept.push({ id, name: c.name, reason: `عليه ${why}` })
          continue
        }
        // preserve name and phone on finished/cancelled historical orders and paid sales before removing the customer record
        if (c.total_orders > 0) {
          await q.exec(
            `UPDATE dbo.tailoring_orders
                SET customer_name = COALESCE(NULLIF(customer_name, N''), @name),
                    customer_phone = COALESCE(NULLIF(customer_phone, N''), @phone),
                    customer_id = NULL
              WHERE customer_id = @id`,
            { id, name: c.name, phone: c.phone }
          )
        }
        if (c.sales > 0) {
          await q.exec(
            `UPDATE dbo.sales
                SET customer_name = COALESCE(NULLIF(customer_name, N''), @name),
                    customer_phone = COALESCE(NULLIF(customer_phone, N''), @phone),
                    customer_id = NULL
              WHERE customer_id = @id`,
            { id, name: c.name, phone: c.phone }
          )
        }
        await q.exec('DELETE FROM dbo.customers WHERE id = @id', { id })
        await audit(q, 'DELETE', 'customer', id, { name: c.name, phone: c.phone, app_id: c.app_id })
        out.deleted.push(id)
      }
      return out
    })
  }

  /**
   * Joins duplicates into one customer: their tailoring orders move to the kept customer, an empty field
   * (phone, measurement, notes, tailors, app number) is filled from the others, then the others are deleted.
   * Sales invoices never change customer, so at most one of them may have invoices, and it must be the kept one.
   */
  async merge(input: CustomerMergeInput): Promise<{ id: number; merged: number }> {
    const { keepId, ids } = CustomerMergeInput.parse(input)
    const others = [...new Set(ids)].filter((x) => x !== keepId)
    if (!others.length) throw new AppError('اختار عميلين على الأقل للدمج')
    return this.db.tx(async (q) => {
      type Row = { id: number; name: string; phone: string | null; notes: string | null; app_id: number | null; measurements: string | null; jacket_notes: string | null; trouser_notes: string | null; jacket_tailor: string | null; trouser_tailor: string | null; shirt_tailor: string | null; sales: number }
      const read = (id: number) =>
        q.one<Row>(
          `SELECT c.id, c.name, c.phone, c.notes, c.app_id, c.measurements, c.jacket_notes, c.trouser_notes, c.jacket_tailor, c.trouser_tailor, c.shirt_tailor,
                  (SELECT COUNT(*) FROM dbo.sales WHERE customer_id = c.id) AS sales
             FROM dbo.customers c WITH (UPDLOCK, HOLDLOCK) WHERE c.id = @id`,
          { id }
        )
      const keep = await read(keepId)
      if (!keep) throw new AppError('العميل اللي هيفضل مش موجود')
      const rows: Row[] = []
      for (const id of others) {
        const r = await read(id)
        if (r) rows.push(r)
      }
      if (!rows.length) return { id: keepId, merged: 0 }
      const withSales = rows.find((r) => r.sales > 0)
      if (withSales) throw new AppError(`«${withSales.name}» عليه فواتير بيع، فلازم هو اللي يفضل. اختاره هو كالعميل الأساسي.`)

      const m = parseMeasurements(keep.measurements)
      const v: Record<string, ParamValue> = {}
      const fill = (col: keyof Row, val: unknown) => {
        if ((keep[col] === null || keep[col] === '') && val !== null && val !== '' && v[col] === undefined) v[col] = val as ParamValue
      }
      for (const r of rows) {
        fill('phone', r.phone)
        fill('notes', r.notes)
        fill('jacket_notes', r.jacket_notes)
        fill('trouser_notes', r.trouser_notes)
        fill('jacket_tailor', r.jacket_tailor)
        fill('trouser_tailor', r.trouser_tailor)
        fill('shirt_tailor', r.shirt_tailor)
        const om = parseMeasurements(r.measurements)
        for (const k of Object.keys(om) as (keyof typeof om)[]) if (!m[k]) m[k] = om[k]
      }
      const appId = keep.app_id ?? rows.find((r) => r.app_id)?.app_id ?? null
      if (Object.keys(m).length) v.measurements = JSON.stringify(m)

      for (const r of rows) {
        await q.exec('UPDATE dbo.tailoring_orders SET customer_id = @k WHERE customer_id = @id', { k: keepId, id: r.id })
        await q.exec('DELETE FROM dbo.customers WHERE id = @id', { id: r.id }) // frees its app number too
        await audit(q, 'MERGE', 'customer', r.id, { into: keepId, name: r.name, phone: r.phone, app_id: r.app_id })
      }
      if (appId && !keep.app_id) v.app_id = appId
      const cols = Object.keys(v)
      if (cols.length) await q.exec(`UPDATE dbo.customers SET ${cols.map((c) => `[${c}] = @${c}`).join(', ')} WHERE id = @id`, { ...v, id: keepId })
      return { id: keepId, merged: rows.length }
    })
  }

  /** Customers with the same name (spaces ignored), as suggestions to merge. The one with orders comes first. */
  async duplicates(): Promise<CustomerDuplicateGroup[]> {
    const rows = await this.db.query<Customer & { k: string }>(
      `WITH d AS (SELECT ${NAME_KEY_SQL('name')} AS k FROM dbo.customers GROUP BY ${NAME_KEY_SQL('name')} HAVING COUNT(*) > 1)
       SELECT x.*, ${NAME_KEY_SQL('x.name')} AS k FROM (${CUSTOMER_SELECT}) x
        WHERE ${NAME_KEY_SQL('x.name')} IN (SELECT k FROM d)
        ORDER BY k, x.orders DESC, x.id`
    )
    const groups = new Map<string, Customer[]>()
    for (const r of rows) {
      const { k, ...c } = r
      if (!groups.has(k)) groups.set(k, [])
      groups.get(k)!.push(c as Customer)
    }
    return [...groups.values()].map((customers) => ({ name: customers[0].name, customers }))
  }
}
