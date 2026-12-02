import { FabricInput, FabricListInput, FabricUpdateInput, NamedInput, StockAdjustInput, ListFilterInput } from '@shared/contracts'
import { lineAmount, wacIssueCost } from '@shared/money'
import { today } from '@shared/dates'
import type { Fabric, Lookup, Paged, StockMovement } from '@shared/types'
import { AppError, type Database, type Queryable } from '../db/sqlserver'

/**
 * No movement other than the opening balance, and no tailoring line except RELEASED ones
 * (reservations dropped before cutting: no stock moved, no cost).
 */
const OPENING_ONLY = (fid: string) => `NOT EXISTS (SELECT 1 FROM dbo.stock_movements m WHERE m.fabric_id = ${fid} AND m.kind <> 'OPENING')
              AND NOT EXISTS (SELECT 1 FROM dbo.tailoring_fabric_lines l WHERE l.fabric_id = ${fid} AND l.state <> 'RELEASED')`
import { audit, lockFabric, moveStock } from '../accounting/stock'

export const FABRIC_SELECT = `
  SELECT f.id, f.sku, f.name, f.type_id, t.name AS type_name, f.supplier_id, s.name AS supplier_name,
         f.last_purchase_cost, f.default_sell_price, f.initial_qty, f.stock_qty, f.stock_value, f.reserved_qty,
         f.stock_qty - f.reserved_qty AS available_qty,
         CASE WHEN f.stock_qty > 0 THEN (f.stock_value * 100 + f.stock_qty / 2) / f.stock_qty ELSE f.last_purchase_cost END AS avg_cost,
         f.low_stock_qty,
         CAST(CASE WHEN f.low_stock_qty IS NOT NULL AND f.stock_qty - f.reserved_qty <= f.low_stock_qty THEN 1 ELSE 0 END AS BIT) AS is_low,
         f.is_archived, f.notes,
         CAST(CASE WHEN EXISTS (SELECT 1 FROM dbo.stock_movements m WHERE m.fabric_id = f.id)
                     OR EXISTS (SELECT 1 FROM dbo.tailoring_fabric_lines l WHERE l.fabric_id = f.id) THEN 1 ELSE 0 END AS BIT) AS has_history,
         CAST(CASE WHEN ${OPENING_ONLY('f.id')} THEN 1 ELSE 0 END AS BIT) AS can_delete,
         CONVERT(VARCHAR(19), f.created_at, 120) AS created_at
    FROM dbo.fabrics f
    LEFT JOIN dbo.fabric_types t ON t.id = f.type_id
    LEFT JOIN dbo.suppliers s ON s.id = f.supplier_id`

async function resolveType(q: Queryable, typeId?: number | null, typeName?: string | null): Promise<number | null> {
  if (typeId) return typeId
  if (!typeName) return null
  const existing = await q.one<{ id: number }>('SELECT id FROM dbo.fabric_types WHERE name = @n', { n: typeName })
  if (existing) return existing.id
  const r = await q.one<{ id: number }>('INSERT INTO dbo.fabric_types(name) OUTPUT inserted.id VALUES (@n)', { n: typeName })
  return r!.id
}

export class InventoryService {
  constructor(private db: Database) {}

  async list(input: FabricListInput): Promise<Fabric[]> {
    const f = FabricListInput.parse(input)
    const where: string[] = []
    if (!f.includeArchived) where.push('f.is_archived = 0')
    if (f.typeId) where.push('f.type_id = @typeId')
    if (f.search) where.push('(f.name LIKE @s OR f.sku LIKE @s OR t.name LIKE @s OR s.name LIKE @s)')
    if (f.lowStockOnly) where.push('f.low_stock_qty IS NOT NULL AND f.stock_qty - f.reserved_qty <= f.low_stock_qty')
    return this.db.query<Fabric>(
      `${FABRIC_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY f.is_archived, f.name`,
      { typeId: f.typeId ?? null, s: f.search ? `%${f.search}%` : null }
    )
  }

  async get(id: number): Promise<Fabric> {
    const f = await this.db.one<Fabric>(`${FABRIC_SELECT} WHERE f.id = @id`, { id })
    if (!f) throw new AppError('صنف القماش غير موجود')
    return f
  }

  async create(input: FabricInput): Promise<Fabric> {
    const d = FabricInput.parse(input)
    const id = await this.db.tx(async (q) => {
      const typeId = await resolveType(q, d.typeId, d.typeName)
      const r = await q.one<{ id: number }>(
        `INSERT INTO dbo.fabrics(sku, name, type_id, supplier_id, last_purchase_cost, default_sell_price, initial_qty, low_stock_qty, notes)
         OUTPUT inserted.id VALUES (@sku, @name, @type, @sup, @cost, @sell, @init, @low, @notes)`,
        {
          sku: d.sku,
          name: d.name,
          type: typeId,
          sup: d.supplierId ?? null,
          cost: d.purchaseCost,
          sell: d.sellPrice ?? null,
          init: d.initialQty,
          low: d.lowStockQty ?? null,
          notes: d.notes
        }
      )
      const fabricId = r!.id
      if (d.initialQty > 0) {
        await moveStock(q, {
          fabricId,
          kind: 'OPENING',
          qtyDelta: d.initialQty,
          valueDelta: lineAmount(d.initialQty, d.purchaseCost),
          date: d.date,
          refType: 'FABRIC',
          refId: fabricId,
          note: 'رصيد أول المدة'
        })
      }
      await audit(q, 'CREATE', 'fabric', fabricId, d)
      return fabricId
    })
    return this.get(id)
  }

  /**
   * Updates descriptive data and the *reference* prices. The stock value (and therefore the cost of
   * any future sale) is driven by purchases, so editing prices here never rewrites history.
   *
   * A changed quantity is never written over the balance; it is booked in the ledger:
   *  - fabric with only an opening balance → an OPENING correction (a typo fix, no effect on profit);
   *  - otherwise → a count ADJUSTMENT (shown in reports as an inventory gain/loss).
   */
  async update(input: FabricUpdateInput): Promise<Fabric> {
    const d = FabricUpdateInput.parse(input)
    await this.db.tx(async (q) => {
      const before = await q.one<Record<string, unknown>>('SELECT * FROM dbo.fabrics WHERE id = @id', { id: d.id })
      if (!before) throw new AppError('صنف القماش غير موجود')
      delete before.row_ver // binary sync column, not useful in the audit trail
      const typeId = await resolveType(q, d.typeId, d.typeName)
      await q.exec(
        `UPDATE dbo.fabrics SET sku=@sku, name=@name, type_id=@type, supplier_id=@sup, last_purchase_cost=@cost,
                default_sell_price=@sell, low_stock_qty=@low, notes=@notes, updated_at=SYSDATETIME() WHERE id=@id`,
        {
          id: d.id,
          sku: d.sku,
          name: d.name,
          type: typeId,
          sup: d.supplierId ?? null,
          cost: d.purchaseCost,
          sell: d.sellPrice ?? null,
          low: d.lowStockQty ?? null,
          notes: d.notes
        }
      )
      await audit(q, 'UPDATE', 'fabric', d.id, { before, after: d })
      const b = before as { stock_qty: number; stock_value: number }
      const ok = await q.one<{ ok: number }>(`SELECT CASE WHEN ${OPENING_ONLY('@id')} THEN 1 ELSE 0 END AS ok`, { id: d.id })
      if (ok!.ok) {
        // only an opening balance: quantity AND purchase price define it, so both can be corrected
        const qty = d.stockQty ?? b.stock_qty
        if (qty !== b.stock_qty || lineAmount(qty, d.purchaseCost) !== b.stock_value) await this.correctOpening(q, d.id, qty, d.purchaseCost)
      } else if (d.stockQty != null && d.stockQty !== b.stock_qty) {
        await this.adjustIn(q, d.id, d.stockQty, d.date ?? today(), d.stockReason ?? 'تعديل الكمية من بيانات الصنف')
      }
    })
    return this.get(d.id)
  }

  /**
   * Opening-balance correction: brings the balance to newQty valued at unitCost, with OPENING movements
   * (not part of profit) dated on the original opening date; initial_qty follows.
   */
  private async correctOpening(q: Queryable, fabricId: number, newQty: number, unitCost: number): Promise<void> {
    const f = await lockFabric(q, fabricId)
    const info = await q.one<{ d: string | null }>(
      `SELECT CONVERT(CHAR(10), MIN(business_date), 23) AS d FROM dbo.stock_movements WHERE fabric_id=@id AND kind='OPENING'`,
      { id: fabricId }
    )
    const date = info!.d ?? today()
    const target = lineAmount(newQty, unitCost)
    const dq = newQty - f.stock_qty
    const dv = target - f.stock_value
    const base = { fabricId, kind: 'OPENING' as const, date, refType: 'FABRIC', refId: fabricId, note: 'تصحيح رصيد أول المدة' }
    if ((dq > 0 && dv >= 0) || (dq < 0 && dv <= 0 && newQty > 0)) {
      await moveStock(q, { ...base, qtyDelta: dq, valueDelta: dv })
    } else {
      // value moves against the quantity (or only the price changed): take the old balance out, put the new one in
      if (f.stock_qty > 0) await moveStock(q, { ...base, qtyDelta: -f.stock_qty })
      if (newQty > 0) await moveStock(q, { ...base, qtyDelta: newQty, valueDelta: target })
    }
    await q.exec('UPDATE dbo.fabrics SET initial_qty=@n WHERE id=@id', { n: newQty, id: fabricId })
    await audit(q, 'CORRECT_OPENING', 'fabric', fabricId, { from: { qty: f.stock_qty, value: f.stock_value }, to: { qty: newQty, value: target } })
  }

  /**
   * Hard delete for a fabric whose only history is its opening balance (the opening rows go with it).
   * A fabric used in any sale, purchase, adjustment or tailoring order can only be archived.
   */
  async remove(id: number): Promise<{ deleted: boolean; archived: boolean }> {
    return this.db.tx(async (q) => {
      const f = await lockFabric(q, id)
      const ok = await q.one<{ ok: number }>(
        `SELECT CASE WHEN ${OPENING_ONLY('@id')}
                      AND NOT EXISTS (SELECT 1 FROM dbo.sale_lines WHERE fabric_id=@id)
                      AND NOT EXISTS (SELECT 1 FROM dbo.purchase_lines WHERE fabric_id=@id) THEN 1 ELSE 0 END AS ok`,
        { id }
      )
      if (!ok!.ok) {
        throw new AppError(`لا يمكن حذف "${f.name}" لأنه مرتبط بعمليات بيع أو شراء أو تفصيل مسجلة. يمكنك أرشفته بدلاً من الحذف.`)
      }
      await q.exec(`EXEC sp_set_session_context @key = N'delete_fabric_id', @value = @id`, { id })
      try {
        await q.exec('DELETE FROM dbo.stock_movements WHERE fabric_id=@id', { id })
        await q.exec(`DELETE FROM dbo.tailoring_fabric_lines WHERE fabric_id=@id AND state='RELEASED'`, { id })
      } finally {
        await q.exec(`EXEC sp_set_session_context @key = N'delete_fabric_id', @value = NULL`)
      }
      await q.exec('DELETE FROM dbo.fabrics WHERE id=@id', { id })
      await audit(q, 'DELETE', 'fabric', id, { sku: f.sku, name: f.name, stock_qty: f.stock_qty, stock_value: f.stock_value })
      return { deleted: true, archived: false }
    })
  }

  async setArchived(id: number, archived: boolean): Promise<Fabric> {
    await this.db.tx(async (q) => {
      const f = await lockFabric(q, id)
      if (archived && f.reserved_qty > 0) throw new AppError('لا يمكن أرشفة صنف عليه كمية محجوزة لطلبات تفصيل مفتوحة')
      await q.exec('UPDATE dbo.fabrics SET is_archived=@a, updated_at=SYSDATETIME() WHERE id=@id', { a: archived, id })
      await audit(q, archived ? 'ARCHIVE' : 'UNARCHIVE', 'fabric', id)
    })
    return this.get(id)
  }

  /** Physical count correction. Booked as an ADJUSTMENT movement (gain/loss shown in reports). */
  async adjust(input: StockAdjustInput): Promise<{ qtyDelta: number; valueDelta: number }> {
    const d = StockAdjustInput.parse(input)
    return this.db.tx((q) => this.adjustIn(q, d.fabricId, d.countedQty, d.date, d.reason))
  }

  private async adjustIn(q: Queryable, fabricId: number, countedQty: number, date: string, reason: string): Promise<{ qtyDelta: number; valueDelta: number }> {
    const d = { fabricId, countedQty, date, reason }
    const f = await lockFabric(q, d.fabricId)
    const delta = d.countedQty - f.stock_qty
    if (delta === 0) throw new AppError('الكمية المعدودة مطابقة للرصيد الحالي، لا توجد تسوية')
    if (d.countedQty < f.reserved_qty) throw new AppError('الكمية المعدودة أقل من الكمية المحجوزة لطلبات التفصيل')
    let valueDelta: number
    if (delta < 0) {
      valueDelta = -wacIssueCost(f.stock_qty, f.stock_value, -delta)
    } else {
      const ref = await q.one<{ c: number }>(
        `SELECT CASE WHEN stock_qty > 0 THEN (stock_value * 100 + stock_qty / 2) / stock_qty ELSE last_purchase_cost END AS c FROM dbo.fabrics WHERE id=@id`,
        { id: d.fabricId }
      )
      valueDelta = lineAmount(delta, ref!.c)
    }
    await moveStock(q, {
      fabricId: d.fabricId,
      kind: 'ADJUSTMENT',
      qtyDelta: delta,
      valueDelta: delta > 0 ? valueDelta : undefined,
      useReserved: false,
      date: d.date,
      refType: 'ADJ',
      refId: d.fabricId,
      note: d.reason
    })
    await audit(q, 'ADJUST', 'fabric', d.fabricId, { ...d, delta, valueDelta })
    return { qtyDelta: delta, valueDelta }
  }

  async movements(fabricId: number | null, input: ListFilterInput): Promise<Paged<StockMovement>> {
    const f = ListFilterInput.parse(input)
    const where: string[] = []
    if (fabricId) where.push('m.fabric_id = @fid')
    if (f.from) where.push('m.business_date >= @from')
    if (f.to) where.push('m.business_date <= @to')
    if (f.kind) where.push('m.kind = @kind')
    const w = where.length ? 'WHERE ' + where.join(' AND ') : ''
    const params = { fid: fabricId, from: f.from ?? null, to: f.to ?? null, kind: f.kind, off: (f.page - 1) * f.pageSize, ps: f.pageSize }
    const [rows, total] = await this.db.multi(
      `SELECT m.id, m.fabric_id, fb.name AS fabric_name, CONVERT(CHAR(10), m.business_date, 23) AS business_date,
              CONVERT(VARCHAR(19), m.created_at, 120) AS created_at, m.kind, m.qty_delta, m.value_delta, m.ref_type, m.ref_id,
              COALESCE(s.invoice_no, p.purchase_no, o.order_no) AS ref_no,
              m.qty_after, m.value_after, m.note
         FROM dbo.stock_movements m
         JOIN dbo.fabrics fb ON fb.id = m.fabric_id
         LEFT JOIN dbo.sales s ON m.ref_type = 'SALE' AND s.id = m.ref_id
         LEFT JOIN dbo.purchases p ON m.ref_type = 'PURCHASE' AND p.id = m.ref_id
         LEFT JOIN dbo.tailoring_orders o ON m.ref_type = 'TAILORING' AND o.id = m.ref_id
         ${w}
         ORDER BY m.id DESC OFFSET @off ROWS FETCH NEXT @ps ROWS ONLY;
       SELECT COUNT(*) AS n FROM dbo.stock_movements m ${w};`,
      params
    )
    return { rows: rows as unknown as StockMovement[], total: (total[0] as { n: number }).n, page: f.page, pageSize: f.pageSize }
  }

  // ---------------------------------------------------------------- lookups
  async types(): Promise<Lookup[]> {
    return this.db.query<Lookup>(
      `SELECT t.id, t.name, (SELECT COUNT(*) FROM dbo.fabrics f WHERE f.type_id = t.id) AS usage FROM dbo.fabric_types t ORDER BY t.name`
    )
  }

  async saveType(input: { id?: number | null; name: string }): Promise<Lookup> {
    const name = input.name?.trim()
    if (!name) throw new AppError('اسم النوع مطلوب')
    return this.db.tx(async (q) => {
      if (input.id) {
        await q.exec('UPDATE dbo.fabric_types SET name=@n WHERE id=@id', { n: name, id: input.id })
        return { id: input.id, name }
      }
      const r = await q.one<{ id: number }>('INSERT INTO dbo.fabric_types(name) OUTPUT inserted.id VALUES (@n)', { n: name })
      return { id: r!.id, name }
    })
  }

  async deleteType(id: number): Promise<void> {
    await this.db.tx(async (q) => {
      const u = await q.one<{ n: number }>('SELECT COUNT(*) AS n FROM dbo.fabrics WHERE type_id=@id', { id })
      if (u!.n > 0) throw new AppError('لا يمكن حذف نوع مستخدم في أصناف')
      await q.exec('DELETE FROM dbo.fabric_types WHERE id=@id', { id })
    })
  }

  async suppliers(includeArchived = false): Promise<Lookup[]> {
    return this.db.query<Lookup>(
      `SELECT s.id, s.name, s.phone, s.notes, s.is_archived,
              (SELECT COUNT(*) FROM dbo.fabrics f WHERE f.supplier_id = s.id) + (SELECT COUNT(*) FROM dbo.purchases p WHERE p.supplier_id = s.id) AS usage
         FROM dbo.suppliers s ${includeArchived ? '' : 'WHERE s.is_archived = 0'} ORDER BY s.name`
    )
  }

  async saveSupplier(input: NamedInput): Promise<Lookup> {
    const d = NamedInput.parse(input)
    return this.db.tx(async (q) => {
      if (d.id) {
        await q.exec('UPDATE dbo.suppliers SET name=@n, phone=@p, notes=@notes WHERE id=@id', { n: d.name, p: d.phone, notes: d.notes, id: d.id })
        return { id: d.id, name: d.name, phone: d.phone, notes: d.notes }
      }
      const r = await q.one<{ id: number }>('INSERT INTO dbo.suppliers(name, phone, notes) OUTPUT inserted.id VALUES (@n, @p, @notes)', {
        n: d.name,
        p: d.phone,
        notes: d.notes
      })
      return { id: r!.id, name: d.name, phone: d.phone, notes: d.notes }
    })
  }

  async archiveSupplier(id: number, archived: boolean): Promise<void> {
    await this.db.exec('UPDATE dbo.suppliers SET is_archived=@a WHERE id=@id', { a: archived, id })
  }

  async customers(search?: string | null): Promise<Lookup[]> {
    return this.db.query<Lookup>(
      `SELECT TOP 50 id, name, phone, notes FROM dbo.customers
        ${search ? 'WHERE name LIKE @s OR phone LIKE @s' : ''} ORDER BY name`,
      { s: search ? `%${search}%` : null }
    )
  }

  async saveCustomer(input: NamedInput): Promise<Lookup> {
    const d = NamedInput.parse(input)
    return this.db.tx(async (q) => {
      if (d.id) {
        await q.exec('UPDATE dbo.customers SET name=@n, phone=@p, notes=@notes WHERE id=@id', { n: d.name, p: d.phone, notes: d.notes, id: d.id })
        return { id: d.id, name: d.name, phone: d.phone }
      }
      const r = await q.one<{ id: number }>('INSERT INTO dbo.customers(name, phone, notes) OUTPUT inserted.id VALUES (@n, @p, @notes)', {
        n: d.name,
        p: d.phone,
        notes: d.notes
      })
      return { id: r!.id, name: d.name, phone: d.phone }
    })
  }
}
