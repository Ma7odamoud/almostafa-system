import { Database, withMaster, type DbConfig } from './db/sqlserver'
import { migrate } from './db/schema'
import type { Services } from './services'

export const RESET_CONFIRM_WORD = 'مسح'

interface Catalog {
  types: { id: number; name: string }[]
  suppliers: { id: number; name: string; phone: string | null; notes: string | null; is_archived: boolean }[]
  categories: { name: string; is_archived: boolean }[]
  customers: {
    name: string
    phone: string | null
    notes: string | null
    app_id: number | null
    measurements: string | null
    jacket_notes: string | null
    trouser_notes: string | null
    jacket_tailor: string | null
    trouser_tailor: string | null
    shirt_tailor: string | null
  }[]
  fabrics: {
    sku: string
    name: string
    type_id: number | null
    supplier_id: number | null
    last_purchase_cost: number
    default_sell_price: number | null
    low_stock_qty: number | null
    notes: string | null
    is_archived: boolean
  }[]
}

/**
 * Wipes every transaction and starts a clean database.
 *  1. verified SAFETY backup (restorable from the Backup screen)
 *  2. drop + recreate the database through the normal migrations
 *  3. restore shop settings, and optionally the catalog (fabrics with zero stock, suppliers, types, categories, customers)
 * The caller reconnects the app afterwards.
 */
export async function resetAllData(s: Services, cfg: DbConfig, opts: { keepCatalog: boolean; confirm: string }): Promise<{ safetyBackup: string }> {
  if (opts.confirm.trim() !== RESET_CONFIRM_WORD) throw new Error(`اكتب كلمة "${RESET_CONFIRM_WORD}" للتأكيد`)

  const settings = s.settings.all()
  let catalog: Catalog | null = null
  if (opts.keepCatalog) {
    const [types, suppliers, categories, customers, fabrics] = await s.db.multi(
      `SELECT id, name FROM dbo.fabric_types;
       SELECT id, name, phone, notes, is_archived FROM dbo.suppliers;
       SELECT name, is_archived FROM dbo.expense_categories WHERE is_system = 0;
       SELECT name, phone, notes, app_id, measurements, jacket_notes, trouser_notes, jacket_tailor, trouser_tailor, shirt_tailor FROM dbo.customers;
       SELECT sku, name, type_id, supplier_id, last_purchase_cost, default_sell_price, low_stock_qty, notes, is_archived FROM dbo.fabrics;`
    )
    catalog = { types, suppliers, categories, customers, fabrics } as unknown as Catalog
  }

  const safety = await s.backup.backup('SAFETY')
  await s.db.close()

  await withMaster(cfg, (m) =>
    m.exec(
      `IF DB_ID(@db) IS NOT NULL
       BEGIN
         DECLARE @s NVARCHAR(MAX) = N'ALTER DATABASE ' + QUOTENAME(@db) + N' SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ' + QUOTENAME(@db);
         EXEC(@s);
       END`,
      { db: cfg.database }
    )
  )

  const db = await Database.open(cfg)
  try {
    await migrate(db)
    await db.tx(async (q) => {
      for (const [k, v] of Object.entries(settings)) {
        await q.exec(
          `MERGE dbo.settings AS t USING (SELECT @k AS k) AS x ON t.k = x.k
           WHEN MATCHED THEN UPDATE SET v = @v WHEN NOT MATCHED THEN INSERT (k, v) VALUES (@k, @v);`,
          { k, v }
        )
      }
      if (!catalog) return
      const typeMap = new Map<number, number>()
      for (const t of catalog.types) {
        const r = await q.one<{ id: number }>('INSERT INTO dbo.fabric_types(name) OUTPUT inserted.id VALUES (@n)', { n: t.name })
        typeMap.set(t.id, r!.id)
      }
      const supMap = new Map<number, number>()
      for (const x of catalog.suppliers) {
        const r = await q.one<{ id: number }>('INSERT INTO dbo.suppliers(name, phone, notes, is_archived) OUTPUT inserted.id VALUES (@n, @p, @no, @a)', {
          n: x.name,
          p: x.phone,
          no: x.notes,
          a: x.is_archived
        })
        supMap.set(x.id, r!.id)
      }
      for (const c of catalog.categories) await q.exec('INSERT INTO dbo.expense_categories(name, is_archived) VALUES (@n, @a)', { n: c.name, a: c.is_archived })
      for (const c of catalog.customers)
        await q.exec(
          `INSERT INTO dbo.customers(name, phone, notes, app_id, measurements, jacket_notes, trouser_notes, jacket_tailor, trouser_tailor, shirt_tailor)
           VALUES (@n, @p, @no, @a, @m, @jn, @tn, @jt, @tt, @st)`,
          { n: c.name, p: c.phone, no: c.notes, a: c.app_id, m: c.measurements, jn: c.jacket_notes, tn: c.trouser_notes, jt: c.jacket_tailor, tt: c.trouser_tailor, st: c.shirt_tailor }
        )
      for (const f of catalog.fabrics) {
        await q.exec(
          `INSERT INTO dbo.fabrics(sku, name, type_id, supplier_id, last_purchase_cost, default_sell_price, low_stock_qty, notes, is_archived)
           VALUES (@sku, @name, @t, @s, @c, @p, @low, @notes, @a)`,
          {
            sku: f.sku,
            name: f.name,
            t: f.type_id ? (typeMap.get(f.type_id) ?? null) : null,
            s: f.supplier_id ? (supMap.get(f.supplier_id) ?? null) : null,
            c: f.last_purchase_cost,
            p: f.default_sell_price,
            low: f.low_stock_qty,
            notes: f.notes,
            a: f.is_archived
          }
        )
      }
    })
  } finally {
    await db.close()
  }
  return { safetyBackup: safety.path }
}
