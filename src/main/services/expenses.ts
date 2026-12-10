import { CategoryInput, ExpenseInput, ListFilterInput, ReverseInput } from '@shared/contracts'
import type { Expense, Lookup, Paged } from '@shared/types'
import { AppError, type Database } from '../db/sqlserver'
import { audit } from '../accounting/stock'
import { pageClause } from './common'
import { insertRow } from '../sync/context'

const SELECT = `
  SELECT e.id, e.expense_no, e.category_id, c.name AS category_name, e.name, e.amount,
         CONVERT(CHAR(10), e.business_date, 23) AS business_date, CONVERT(VARCHAR(19), e.created_at, 120) AS created_at,
         e.reversal_of_id, e.reversed_by_id, e.reversal_reason, e.notes
    FROM dbo.expenses e JOIN dbo.expense_categories c ON c.id = e.category_id`

/** Operating expenses only. Fabric purchases are inventory and per-order tailor fees live on the order. */
export class ExpenseService {
  constructor(private db: Database) {}

  async create(input: ExpenseInput): Promise<Expense> {
    const d = ExpenseInput.parse(input)
    const id = await this.db.tx(async (q) => {
      if (d.appMsgId) {
        const done = await q.one<{ id: number }>('SELECT id FROM dbo.expenses WHERE app_msg_id = @m', { m: d.appMsgId })
        if (done) return done.id
      }
      const cat = await q.one<{ id: number }>('SELECT id FROM dbo.expense_categories WHERE id=@id', { id: d.categoryId })
      if (!cat) throw new AppError('بند المصروف غير موجود')
      const id = await insertRow(q, 'expenses', {
        category_id: d.categoryId,
        name: d.name,
        amount: d.amount,
        business_date: d.date,
        notes: d.notes,
        app_msg_id: d.appMsgId ?? null
      })
      await audit(q, 'CREATE', 'expense', id, d)
      return id
    })
    return this.get(id)
  }

  async reverse(input: ReverseInput): Promise<Expense> {
    const d = ReverseInput.parse(input)
    const rid = await this.db.tx(async (q) => {
      const e = await q.one<{ id: number; category_id: number; name: string; amount: number; reversal_of_id: number | null; reversed_by_id: number | null; expense_no: string; business_date: string }>(
        `SELECT id, category_id, name, amount, reversal_of_id, reversed_by_id, expense_no, CONVERT(CHAR(10), business_date, 23) AS business_date
           FROM dbo.expenses WITH (UPDLOCK) WHERE id=@id`,
        { id: d.id }
      )
      if (!e) throw new AppError('المصروف غير موجود')
      if (e.reversal_of_id) throw new AppError('هذا قيد إلغاء ولا يمكن إلغاؤه')
      if (e.reversed_by_id) throw new AppError('تم إلغاء هذا المصروف من قبل')
      if (d.date < e.business_date) throw new AppError('تاريخ الإلغاء قبل تاريخ المصروف')
      const rid = await insertRow(q, 'expenses', {
        category_id: e.category_id,
        name: e.name,
        amount: -e.amount,
        business_date: d.date,
        reversal_of_id: e.id,
        reversal_reason: d.reason,
        notes: `إلغاء المصروف ${e.expense_no}`
      })
      await q.exec('UPDATE dbo.expenses SET reversed_by_id=@r WHERE id=@id', { r: rid, id: e.id })
      await audit(q, 'REVERSE', 'expense', e.id, d)
      return rid
    })
    return this.get(rid)
  }

  async get(id: number): Promise<Expense> {
    const e = await this.db.one<Expense>(`${SELECT} WHERE e.id=@id`, { id })
    if (!e) throw new AppError('المصروف غير موجود')
    return e
  }

  async list(input: ListFilterInput): Promise<Paged<Expense> & { totalAmount: number }> {
    const f = ListFilterInput.parse(input)
    const where: string[] = []
    if (f.from) where.push('e.business_date >= @from')
    if (f.to) where.push('e.business_date <= @to')
    if (f.categoryId) where.push('e.category_id = @cat')
    if (f.search) where.push('(e.name LIKE @s OR e.notes LIKE @s OR e.expense_no LIKE @s)')
    const w = where.length ? 'WHERE ' + where.join(' AND ') : ''
    const params = { from: f.from ?? null, to: f.to ?? null, cat: f.categoryId ?? null, s: f.search ? `%${f.search}%` : null, ...pageClause(f.page, f.pageSize) }
    const [rows, total] = await this.db.multi(
      `${SELECT} ${w} ORDER BY e.business_date DESC, e.id DESC OFFSET @off ROWS FETCH NEXT @ps ROWS ONLY;
       SELECT COUNT(*) AS n, ISNULL(SUM(e.amount), 0) AS amount FROM dbo.expenses e ${w};`,
      params
    )
    const t = total[0] as { n: number; amount: number }
    return { rows: rows as unknown as Expense[], total: t.n, page: f.page, pageSize: f.pageSize, totalAmount: t.amount }
  }

  /** Totals for today / this week / this month / custom range in one round trip. */
  async totals(ranges: Record<string, { from: string; to: string }>): Promise<Record<string, number>> {
    const keys = Object.keys(ranges)
    if (keys.length === 0) return {}
    const params: Record<string, string> = {}
    const cols = keys.map((k, i) => {
      params[`f${i}`] = ranges[k].from
      params[`t${i}`] = ranges[k].to
      return `ISNULL(SUM(CASE WHEN business_date BETWEEN @f${i} AND @t${i} THEN amount END), 0) AS [k${i}]`
    })
    const minFrom = keys.map((k) => ranges[k].from).sort()[0]
    const maxTo = keys.map((k) => ranges[k].to).sort().reverse()[0]
    const row = await this.db.one<Record<string, number>>(
      `SELECT ${cols.join(', ')} FROM dbo.expenses WHERE business_date BETWEEN @minF AND @maxT`,
      { ...params, minF: minFrom, maxT: maxTo }
    )
    return Object.fromEntries(keys.map((k, i) => [k, row?.[`k${i}`] ?? 0]))
  }

  async categories(includeArchived = false): Promise<Lookup[]> {
    return this.db.query<Lookup>(
      `SELECT c.id, c.name, c.is_system, c.is_archived, (SELECT COUNT(*) FROM dbo.expenses e WHERE e.category_id = c.id) AS usage
         FROM dbo.expense_categories c ${includeArchived ? '' : 'WHERE c.is_archived = 0'} ORDER BY c.is_system DESC, c.name`
    )
  }

  async saveCategory(input: CategoryInput): Promise<Lookup> {
    const d = CategoryInput.parse(input)
    if (/شراء\s*قماش|مشتريات\s*قماش/.test(d.name)) {
      throw new AppError('مشتريات القماش لا تُسجل كمصروف — سجلها من شاشة المخزن (فاتورة شراء) حتى لا تُحتسب التكلفة مرتين')
    }
    return this.db.tx(async (q) => {
      if (d.id) {
        await q.exec('UPDATE dbo.expense_categories SET name=@n WHERE id=@id', { n: d.name, id: d.id })
        return { id: d.id, name: d.name }
      }
      const id = await insertRow(q, 'expense_categories', { name: d.name })
      return { id, name: d.name }
    })
  }

  async archiveCategory(id: number, archived: boolean): Promise<void> {
    await this.db.tx((q) => q.exec('UPDATE dbo.expense_categories SET is_archived=@a WHERE id=@id', { a: archived, id }))
  }
}
