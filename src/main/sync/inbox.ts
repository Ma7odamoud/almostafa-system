/**
 * Messages from the customers app (mobile and desktop), waiting in the cloud table `app_inbox`.
 *
 * The app connects to the cloud database directly and only ever writes there. The shop computer's sync
 * reads the new messages and records each one as a normal shop operation (the same code as the system's
 * own screens: same fabric reservation, same queue to the cloud), then writes the result on the message so
 * the app can show it. A message is never recorded twice: orders and payments carry the message id in a
 * unique column, and customers are found again by their app number.
 *
 * Message kinds (amounts in EGP and lengths in meters, as the app keeps them):
 *  - customer.save   { appId, name, phone, notes, measurements, jacketNotes, trouserNotes, jacketTailor, trouserTailor, shirtTailor, sysId? }
 *  - order.create    { customer: {...same as customer.save}, orderDate, dueDate, notes, deposit, items: [{ itemType, fabricSource, fabricId, fabricName, meters, price, tailorFee, notes }] }
 *  - order.payment   { orderMsgId, amount, date, note }
 *  - customer.delete { appId, sysId? }   (a customer with invoices or orders is kept, and the app is told why)
 */
import { today } from '@shared/dates'
import { measurementsText, parseMeasurements } from '@shared/measurements'
import { ZodError } from 'zod'
import { AppError, type Queryable } from '../db/sqlserver'
import type { Services } from '../services'
import { NAME_KEY_SQL, nameKey } from '../services/common'
import { recordOp, type OpKind } from './ops'

export interface InboxMessage {
  id: number
  msgId: string
  device: string | null
  kind: string
  payload: unknown
}

export interface InboxDoneItem {
  id: number
  result: unknown
  seqFrom?: number
  seqTo?: number
}

export interface InboxResult {
  done: number
  rejected: number
  pendingDone?: InboxDoneItem[]
}

type Rec = Record<string, unknown>

const normalizeNumberText = (v: unknown): string =>
  String(v ?? '')
    .trim()
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)))
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/٬/g, '')

const piasters = (egp: unknown, label: string): number => {
  let n: number
  if (typeof egp === 'string') {
    const cleaned = normalizeNumberText(egp).replace(/,/g, '')
    n = cleaned === '' ? 0 : Number(cleaned)
  } else {
    n = Number(egp ?? 0)
  }
  if (!Number.isFinite(n) || n < 0) throw new AppError(`${label} غير صحيح`)
  return Math.round(n * 100)
}
const centimeters = (m: unknown): number | null => {
  if (m === null || m === undefined || m === '') return null
  const n = typeof m === 'string' ? Number(normalizeNumberText(m).replace(/,/g, '.')) : Number(m)
  if (!Number.isFinite(n) || n <= 0) throw new AppError('عدد الأمتار غير صحيح')
  return Math.round(n * 100)
}
const str = (v: unknown): string | null => {
  if (v === null || v === undefined) return null
  const s = String(v).trim()
  return s ? s : null
}
const isoDate = (v: unknown): string | null => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null)

/** Reads the new messages from the cloud (oldest first). */
export async function readInbox(cloud: Queryable, limit = 50): Promise<InboxMessage[]> {
  const rows = await cloud.query<{ id: number; msg_id: string; device: string | null; kind: string; payload: string }>(
    `SELECT TOP (@n) id, CONVERT(VARCHAR(36), msg_id) AS msg_id, device, kind, payload FROM dbo.app_inbox WHERE state = 'NEW' ORDER BY id`,
    { n: limit }
  )
  return rows.map((r) => {
    let payload: unknown = null
    try {
      payload = JSON.parse(r.payload)
    } catch {
      payload = null
    }
    return { id: r.id, msgId: r.msg_id.toLowerCase(), device: r.device, kind: r.kind, payload }
  })
}

async function finish(cloud: Queryable, id: number, state: 'DONE' | 'REJECTED', result: unknown, error: string | null): Promise<void> {
  await cloud.exec(`UPDATE dbo.app_inbox SET state = @s, result = @r, error = @e, done_at = SYSDATETIME() WHERE id = @id AND state = 'NEW'`, {
    id,
    s: state,
    r: result === null ? null : JSON.stringify(result),
    e: error ? error.slice(0, 1000) : null
  })
}

/** Marks deferred inbox messages as DONE only when all their recorded shop operations reached the cloud (SENT). */
export async function markInboxDone(cloud: Queryable, items: InboxDoneItem[], shop?: Queryable): Promise<void> {
  for (const item of items) {
    if (shop && item.seqFrom !== undefined && item.seqTo !== undefined && item.seqTo > item.seqFrom) {
      const r = await shop.one<{ bad: number }>(
        `SELECT COUNT(*) AS bad FROM dbo.sync_op_queue WHERE seq > @from AND seq <= @to AND state <> 'SENT'`,
        { from: item.seqFrom, to: item.seqTo }
      )
      if ((r?.bad ?? 0) > 0) {
        await finish(cloud, item.id, 'REJECTED', null, 'تعارض في المزامنة مع السحابة — راجع شاشة تعارضات المزامنة على جهاز المحل')
        continue
      }
    }
    await finish(cloud, item.id, 'DONE', item.result, null)
  }
}

/** Business refusals (not enough fabric, bad values) go back to the app; anything else is retried later. */
function isRefusal(e: unknown): boolean {
  return e instanceof AppError || e instanceof ZodError || (e as Error)?.name === 'ZodError'
}

function refusalText(e: unknown): string {
  if (e instanceof ZodError || (e as Error)?.name === 'ZodError') {
    const issues = (e as ZodError).issues ?? []
    return issues.map((i) => i.message).join('، ') || 'بيانات غير صحيحة'
  }
  return (e as Error).message
}

export type Recorder = (kind: OpKind, payload: unknown) => Promise<unknown>

/** The usual recorder on the shop computer: each message becomes a normal queued shop operation. */
export function shopRecorder(s: Services, appVersion?: string | null): Recorder {
  return (kind, payload) => recordOp(s, kind, payload, 'SHOP', appVersion ?? undefined)
}

/** Records the new messages from the customers app. Stops (and tries again later) on a technical error. */
export async function processInbox(
  shop: Services,
  cloud: Queryable,
  record: Recorder,
  opts?: { deferDone?: boolean }
): Promise<InboxResult> {
  const out: InboxResult = { done: 0, rejected: 0, ...(opts?.deferDone ? { pendingDone: [] } : {}) }
  for (const m of await readInbox(cloud)) {
    const seqFrom = opts?.deferDone
      ? ((await shop.db.one<{ mx: number }>(`SELECT ISNULL(MAX(seq), 0) AS mx FROM dbo.sync_op_queue`))?.mx ?? 0)
      : 0
    let result: unknown
    try {
      result = await applyMessage(shop, m, record)
    } catch (e) {
      if (!isRefusal(e)) throw e
      // the program and the background sync may take the same message at the same moment: the second one
      // hits the unique message id; a second look then finds it recorded
      try {
        result = await applyMessage(shop, m, record)
      } catch {
        await finish(cloud, m.id, 'REJECTED', null, refusalText(e))
        out.rejected++
        continue
      }
    }
    if (opts?.deferDone) {
      const seqTo = (await shop.db.one<{ mx: number }>(`SELECT ISNULL(MAX(seq), 0) AS mx FROM dbo.sync_op_queue`))?.mx ?? seqFrom
      out.pendingDone!.push({ id: m.id, result, seqFrom, seqTo })
    } else {
      await finish(cloud, m.id, 'DONE', result, null)
    }
    out.done++
  }
  return out
}

export async function applyMessage(s: Services, m: InboxMessage, record: Recorder): Promise<unknown> {
  const p = (m.payload ?? {}) as Rec
  if (typeof p !== 'object') throw new AppError('رسالة غير صالحة')
  if (m.kind === 'customer.save') return saveCustomer(s, p, record)
  if (m.kind === 'order.create') return createOrder(s, m.msgId, p, record)
  if (m.kind === 'order.update') return updateOrder(s, m.msgId, p, record)
  if (m.kind === 'order.payment') return addPayment(s, m.msgId, p, record)
  if (m.kind === 'order.setPaid') return setOrderPaid(s, m.msgId, p, record)
  if (m.kind === 'order.deliver') return deliverOrder(s, p, record)
  if (m.kind === 'customer.delete') return deleteCustomer(s, p, record)
  if (m.kind === 'sale.create') return createSale(s, m.msgId, p, record)
  if (m.kind === 'sale.reverse') return reverseSale(s, p, record)
  if (m.kind === 'expense.create') return createExpense(s, m.msgId, p, record)
  if (m.kind === 'expense.reverse') return reverseExpense(s, p, record)
  if (m.kind === 'expense.category.save') return saveExpenseCategory(s, p, record)
  throw new AppError(`نوع رسالة غير معروف: ${m.kind}`)
}

/** Finds the system customer for an app customer: by system id, app number, then phone (not linked yet). */
async function findCustomer(q: Queryable, c: Rec): Promise<number | null> {
  const sysId = Number(c.sysId)
  if (Number.isSafeInteger(sysId) && sysId > 0 && (await q.one('SELECT 1 AS x FROM dbo.customers WHERE id = @id', { id: sysId }))) return sysId
  const appId = Number(c.appId)
  if (Number.isSafeInteger(appId) && appId > 0) {
    const r = await q.one<{ id: number }>('SELECT id FROM dbo.customers WHERE app_id = @a', { a: appId })
    if (r) return r.id
  }
  const phone = str(c.phone)
  if (phone) {
    const r = await q.one<{ id: number }>('SELECT TOP 1 id FROM dbo.customers WHERE phone = @p AND app_id IS NULL ORDER BY id', { p: phone })
    if (r) return r.id
  }
  // the same name (spaces ignored) is the same customer: an order typed in the system by name, then the
  // customer arrives from the app, must not become two customers
  const key = nameKey(str(c.name) ?? '')
  if (key) {
    const r = await q.one<{ id: number }>(`SELECT TOP 1 id FROM dbo.customers WHERE ${NAME_KEY_SQL('name')} = @k AND app_id IS NULL ORDER BY id`, { k: key })
    if (r) return r.id
  }
  return null
}

async function saveCustomer(s: Services, c: Rec, record: Recorder): Promise<{ customerId: number; uid: string }> {
  const id = await findCustomer(s.db, c)
  const appId = Number(c.appId)
  const keep = (k: string) => (k in c ? (str(c[k]) ?? '') : undefined)
  const payload = {
    id,
    name: str(c.name) ?? str(c.phone) ?? 'عميل',
    phone: str(c.phone),
    notes: str(c.notes),
    appId: Number.isSafeInteger(appId) && appId > 0 ? appId : null,
    measurements: c.measurements && typeof c.measurements === 'object' ? c.measurements : undefined,
    jacketNotes: keep('jacketNotes'),
    trouserNotes: keep('trouserNotes'),
    jacketTailor: keep('jacketTailor'),
    trouserTailor: keep('trouserTailor'),
    shirtTailor: keep('shirtTailor')
  }
  // the app can only link a customer that already has an app number (another app device owns it otherwise)
  if (id && payload.appId) {
    const other = await s.db.one<{ app_id: number | null }>('SELECT app_id FROM dbo.customers WHERE id = @id', { id })
    if (other?.app_id && other.app_id !== payload.appId) payload.appId = null
  }
  const r = (await record('customers.save', payload)) as { id: number }
  const row = await s.db.one<{ uid: string }>('SELECT CONVERT(VARCHAR(36), uid) AS uid FROM dbo.customers WHERE id = @id', { id: r.id })
  return { customerId: r.id, uid: (row?.uid ?? '').toLowerCase() }
}

/** The app deleted a customer: the same customer goes from the system too (never one found by phone only). */
async function deleteCustomer(s: Services, c: Rec, record: Recorder): Promise<{ deleted: boolean; customerId: number | null }> {
  let id: number | null = null
  const sysId = Number(c.sysId)
  if (Number.isSafeInteger(sysId) && sysId > 0 && (await s.db.one('SELECT 1 AS x FROM dbo.customers WHERE id = @id', { id: sysId }))) id = sysId
  const appId = Number(c.appId)
  if (!id && Number.isSafeInteger(appId) && appId > 0) id = (await s.db.one<{ id: number }>('SELECT id FROM dbo.customers WHERE app_id = @a', { a: appId }))?.id ?? null
  if (!id) return { deleted: false, customerId: null } // already gone
  const r = (await record('customers.remove', { ids: [id] })) as { kept: { reason: string }[] }
  if (r.kept.length) throw new AppError(`العميل ده اتمسح من البرنامج بس، وفضل في السيستم لأن ${r.kept[0].reason}`)
  return { deleted: true, customerId: id }
}

async function orderResult(s: Services, orderId: number, customerId: number | null) {
  const o = await s.tailoring.get(orderId)
  return { orderId: o.id, orderNo: o.order_no, customerId: customerId ?? o.customer_id, status: o.status, paid: o.paid / 100, remaining: o.remaining / 100 }
}

async function createOrder(s: Services, msgId: string, p: Rec, record: Recorder): Promise<unknown> {
  const deposit = piasters(p.deposit ?? p.paid, 'المدفوع')
  const orderDate = isoDate(p.orderDate ?? p.date) ?? today()
  const done = await s.db.one<{ id: number; customer_id: number | null }>('SELECT id, customer_id FROM dbo.tailoring_orders WHERE app_msg_id = @m', { m: msgId })
  if (done) {
    // If an order was already recorded but somehow missed its deposit, ensure the deposit is recorded once
    if (deposit > 0) {
      const paidRow = await s.db.one<{ paid: number }>('SELECT ISNULL(SUM(amount), 0) AS paid FROM dbo.tailoring_payments WHERE order_id = @id', { id: done.id })
      if ((paidRow?.paid ?? 0) === 0) {
        await record('tailoring.payment', { id: done.id, date: orderDate, kind: 'DEPOSIT', amount: deposit, note: 'عربون', appMsgId: msgId })
      }
    }
    return orderResult(s, done.id, done.customer_id)
  }

  const c = (p.customer ?? {}) as Rec
  const items = Array.isArray(p.items) ? (p.items as Rec[]) : []
  if (!items.length) throw new AppError('الطلب مفيهوش أصناف')
  const mapped = items.map((it, i) => {
    const source = it.fabricSource === 'CUSTOMER' ? 'CUSTOMER' : 'STORE'
    const fabricId = Number(it.fabricId)
    return {
      itemType: str(it.itemType) ?? 'أخرى',
      fabricSource: source,
      fabricId: source === 'STORE' && Number.isSafeInteger(fabricId) && fabricId > 0 ? fabricId : null,
      fabricName: str(it.fabricName),
      qty: centimeters(it.meters),
      price: piasters(it.price, `سعر القطعة ${i + 1}`),
      tailorFee: piasters(it.tailorFee, `تكلفة الترزي للقطعة ${i + 1}`),
      notes: str(it.notes)
    }
  })
  // the customer first (new, or with the measurements taken in this visit)
  const cust = await saveCustomer(s, c, record)
  // Read back the customer's full saved measurements & notes so nothing is ever lost even if the order payload had partial/empty measurements
  const savedCust = await s.db.one<{ measurements: string | null; jacket_notes: string | null; trouser_notes: string | null; jacket_tailor: string | null; trouser_tailor: string | null; shirt_tailor: string | null }>(
    'SELECT measurements, jacket_notes, trouser_notes, jacket_tailor, trouser_tailor, shirt_tailor FROM dbo.customers WHERE id = @id',
    { id: cust.customerId }
  )
  const measures = { ...parseMeasurements(savedCust?.measurements), ...parseMeasurements(JSON.stringify(c.measurements ?? {})) }
  const jNotes = str(c.jacketNotes) ?? savedCust?.jacket_notes ?? null
  const tNotes = str(c.trouserNotes) ?? savedCust?.trouser_notes ?? null
  const tailorLines = [
    (str(c.jacketTailor) ?? savedCust?.jacket_tailor) ? `ترزي الجاكيت: ${str(c.jacketTailor) ?? savedCust?.jacket_tailor}` : '',
    (str(c.trouserTailor) ?? savedCust?.trouser_tailor) ? `ترزي البنطلون: ${str(c.trouserTailor) ?? savedCust?.trouser_tailor}` : '',
    (str(c.shirtTailor) ?? savedCust?.shirt_tailor) ? `ترزي القميص: ${str(c.shirtTailor) ?? savedCust?.shirt_tailor}` : ''
  ].filter(Boolean)
  const baseText = measurementsText(measures, jNotes, tNotes)
  const text = [baseText, tailorLines.join(' • ')].filter(Boolean).join('\n').slice(0, 2000)
  let dueDate = isoDate(p.dueDate)
  if (dueDate && dueDate < orderDate) dueDate = null
  const o = (await record('tailoring.save', {
    customerId: cust.customerId,
    customerName: str(c.name),
    customerPhone: str(c.phone),
    items: mapped,
    orderDate,
    dueDate,
    measurements: text || null,
    notes: str(p.notes) ? `${str(p.notes)}`.slice(0, 1000) : 'من تطبيق العملاء',
    deposit,
    appMsgId: msgId
  })) as { id: number }
  return orderResult(s, o.id, cust.customerId)
}

async function addPayment(s: Services, msgId: string, p: Rec, record: Recorder): Promise<unknown> {
  const orderMsg = str(p.orderMsgId)
  const sysOrderId = Number(p.sysOrderId)
  let order: { id: number; customer_id: number | null } | null = null
  if (Number.isSafeInteger(sysOrderId) && sysOrderId > 0) {
    order = (await s.db.one<{ id: number; customer_id: number | null }>('SELECT id, customer_id FROM dbo.tailoring_orders WHERE id = @id', { id: sysOrderId })) ?? null
  }
  if (!order && orderMsg) {
    order = (await s.db.one<{ id: number; customer_id: number | null }>('SELECT id, customer_id FROM dbo.tailoring_orders WHERE app_msg_id = @m', { m: orderMsg })) ?? null
  }
  if (!order) throw new AppError('الطلب اللي عليه الدفعة مش موجود في السيستم')
  if (await s.db.one('SELECT 1 AS x FROM dbo.tailoring_payments WHERE app_msg_id = @m', { m: msgId })) {
    return orderResult(s, order.id, order.customer_id)
  }
  const amount = piasters(p.amount, 'المبلغ')
  const kind = p.kind === 'REFUND' ? 'REFUND' : 'PAYMENT'
  if (amount > 0) {
    await record('tailoring.payment', {
      id: order.id,
      date: isoDate(p.date) ?? today(),
      kind,
      amount,
      note: str(p.note) ?? (kind === 'REFUND' ? 'تعديل المدفوع من تطبيق العملاء' : 'دفعة من تطبيق العملاء'),
      appMsgId: msgId
    })
  }
  return orderResult(s, order.id, order.customer_id)
}

/** Sets the order's total paid amount to the exact value edited in the app (records PAYMENT or REFUND for the difference). */
async function setOrderPaid(s: Services, msgId: string, p: Rec, record: Recorder): Promise<unknown> {
  const orderMsg = str(p.orderMsgId)
  const sysOrderId = Number(p.sysOrderId)
  let order: { id: number; customer_id: number | null } | null = null
  if (Number.isSafeInteger(sysOrderId) && sysOrderId > 0) {
    order = (await s.db.one<{ id: number; customer_id: number | null }>('SELECT id, customer_id FROM dbo.tailoring_orders WHERE id = @id', { id: sysOrderId })) ?? null
  }
  if (!order && orderMsg) {
    order = (await s.db.one<{ id: number; customer_id: number | null }>('SELECT id, customer_id FROM dbo.tailoring_orders WHERE app_msg_id = @m', { m: orderMsg })) ?? null
  }
  if (!order) throw new AppError('الطلب اللي عليه الدفعة مش موجود في السيستم')
  if (await s.db.one('SELECT 1 AS x FROM dbo.tailoring_payments WHERE app_msg_id = @m', { m: msgId })) {
    return orderResult(s, order.id, order.customer_id)
  }
  const target = piasters(p.paid, 'المدفوع')
  const cur = await s.db.one<{ paid: number }>('SELECT ISNULL(SUM(amount), 0) AS paid FROM dbo.tailoring_payments WHERE order_id = @id', { id: order.id })
  const current = cur?.paid ?? 0
  const diff = target - current
  if (diff !== 0) {
    await record('tailoring.payment', {
      id: order.id,
      date: isoDate(p.date) ?? today(),
      kind: diff > 0 ? 'PAYMENT' : 'REFUND',
      amount: Math.abs(diff),
      note: str(p.note) ?? 'تعديل المدفوع من تطبيق العملاء',
      appMsgId: msgId
    })
  }
  return orderResult(s, order.id, order.customer_id)
}

/** Updates an existing tailoring order from the customers app (price, per-suit item prices, due date, notes, and optional paid amount). */
async function updateOrder(s: Services, msgId: string, p: Rec, record: Recorder): Promise<unknown> {
  const orderMsg = str(p.orderMsgId)
  const sysOrderId = Number(p.sysOrderId)
  let targetId: number | null = null
  if (Number.isSafeInteger(sysOrderId) && sysOrderId > 0) {
    const r = await s.db.one<{ id: number }>('SELECT id FROM dbo.tailoring_orders WHERE id = @id', { id: sysOrderId })
    if (r) targetId = r.id
  }
  if (!targetId && orderMsg) {
    const r = await s.db.one<{ id: number }>('SELECT id FROM dbo.tailoring_orders WHERE app_msg_id = @m', { m: orderMsg })
    if (r) targetId = r.id
  }
  if (!targetId) throw new AppError('الطلب المطلوب تعديله مش موجود في السيستم')

  const cur = await s.tailoring.get(targetId)
  if (cur.status === 'CANCELLED') throw new AppError('الطلب ملغي ولا يمكن تعديله')

  const effDate = isoDate(p.date) ?? today()
  const nextDue = p.dueDate !== undefined ? isoDate(p.dueDate) : cur.due_date
  const nextNotes = p.notes !== undefined ? str(p.notes) : cur.notes

  let nextPrice = cur.suit_price
  let nextTailorFee = cur.tailor_fee
  let nextItems = (cur.items ?? []).map((it) => ({
    itemType: it.item_type,
    fabricSource: it.fabric_source,
    fabricId: it.fabric_source === 'STORE' ? it.fabric_id : null,
    fabricName: it.fabric_name,
    qty: it.qty,
    price: it.price,
    tailorFee: it.tailor_fee,
    notes: it.notes
  }))

  if (Array.isArray(p.items) && p.items.length > 0 && nextItems.length === p.items.length) {
    nextItems = nextItems.map((it, idx) => {
      const inc = (p.items as Rec[])[idx] || {}
      return {
        ...it,
        price: inc.price !== undefined ? piasters(inc.price, `سعر القطعة ${idx + 1}`) : it.price,
        tailorFee: inc.tailorFee !== undefined ? piasters(inc.tailorFee, `تكلفة الترزي للقطعة ${idx + 1}`) : it.tailorFee,
        notes: inc.notes !== undefined ? str(inc.notes) : it.notes
      }
    })
    nextPrice = nextItems.reduce((a, x) => a + x.price, 0)
    nextTailorFee = nextItems.reduce((a, x) => a + x.tailorFee, 0)
  } else if (p.total !== undefined && p.total !== null) {
    nextPrice = piasters(p.total, 'سعر الطلب')
    if (nextItems.length === 1) {
      nextItems = [{ ...nextItems[0], price: nextPrice }]
    }
  }

  if (cur.status === 'PENDING' || cur.status === 'IN_PROGRESS') {
    const validDue = nextDue && nextDue >= cur.order_date ? nextDue : cur.due_date
    const savePayload: Record<string, unknown> = {
      id: cur.id,
      customerId: cur.customer_id,
      customerName: cur.customer_name,
      customerPhone: cur.customer_phone,
      description: cur.description,
      fabricSource: cur.fabric_source,
      extraCosts: cur.extra_costs,
      orderDate: cur.order_date,
      dueDate: validDue,
      measurements: cur.measurements,
      notes: nextNotes,
      deposit: 0
    }
    if (nextItems.length > 0) {
      savePayload.items = nextItems
    } else {
      savePayload.suitPrice = nextPrice
      savePayload.tailorFee = nextTailorFee
      savePayload.lines = (cur.lines ?? [])
        .filter((l) => l.state === 'RESERVED' || l.state === 'CONSUMED')
        .map((l) => ({ fabricId: l.fabric_id, qty: l.qty }))
    }
    await record('tailoring.save', savePayload)
  } else {
    // COMPLETED or DELIVERED: record any price change as an accounting adjustment
    const currentEffectivePrice = cur.paid + cur.remaining
    const delta = nextPrice - currentEffectivePrice
    if (delta !== 0) {
      const adjDate = cur.completed_date && effDate < cur.completed_date ? cur.completed_date : effDate
      await record('tailoring.adjust', {
        id: cur.id,
        date: adjDate,
        revenueDelta: delta,
        tailoringCostDelta: 0,
        note: 'تعديل السعر من تطبيق العملاء'
      })
    }
  }

  if (p.paid !== undefined && p.paid !== null) {
    if (!(await s.db.one('SELECT 1 AS x FROM dbo.tailoring_payments WHERE app_msg_id = @m', { m: msgId }))) {
      const targetPaid = piasters(p.paid, 'المدفوع')
      const curPaidRow = await s.db.one<{ paid: number }>('SELECT ISNULL(SUM(amount), 0) AS paid FROM dbo.tailoring_payments WHERE order_id = @id', { id: cur.id })
      const diff = targetPaid - (curPaidRow?.paid ?? 0)
      if (diff !== 0) {
        await record('tailoring.payment', {
          id: cur.id,
          date: effDate,
          kind: diff > 0 ? 'PAYMENT' : 'REFUND',
          amount: Math.abs(diff),
          note: 'تعديل المدفوع من تطبيق العملاء',
          appMsgId: msgId
        })
      }
    }
  }

  return orderResult(s, cur.id, cur.customer_id)
}

async function deliverOrder(s: Services, p: Rec, record: Recorder): Promise<unknown> {
  const date = isoDate(p.date) ?? today()
  const orderMsg = str(p.orderMsgId)
  const sysOrderId = Number(p.sysOrderId)
  const targets: { id: number; customer_id: number | null; status: string; remaining: number; order_date: string }[] = []

  if (Number.isSafeInteger(sysOrderId) && sysOrderId > 0) {
    const o = await s.db.one<{ id: number; customer_id: number | null; status: string; remaining: number; order_date: string }>(
      `SELECT v.id, v.customer_id, v.status, v.remaining, CONVERT(CHAR(10), t.order_date, 23) AS order_date
         FROM dbo.v_app_orders v JOIN dbo.tailoring_orders t ON t.id = v.id
        WHERE v.id = @id`,
      { id: sysOrderId }
    )
    if (!o) throw new AppError('الطلب المطلوب تسليمه مش موجود في السيستم')
    if (o.status === 'CANCELLED') throw new AppError('الطلب ملغي ولا يمكن تسليمه')
    targets.push(o)
  } else if (orderMsg) {
    const o = await s.db.one<{ id: number; customer_id: number | null; status: string; remaining: number; order_date: string }>(
      `SELECT v.id, v.customer_id, v.status, v.remaining, CONVERT(CHAR(10), t.order_date, 23) AS order_date
         FROM dbo.v_app_orders v JOIN dbo.tailoring_orders t ON t.id = v.id
        WHERE v.app_msg_id = @m`,
      { m: orderMsg }
    )
    if (!o) throw new AppError('الطلب المطلوب تسليمه مش موجود في السيستم')
    if (o.status === 'CANCELLED') throw new AppError('الطلب ملغي ولا يمكن تسليمه')
    targets.push(o)
  } else if (p.deliverAll) {
    const cid = await findCustomer(s.db, {
      sysId: p.customerSysId,
      appId: p.appId,
      phone: p.phone,
      name: p.name
    })
    if (!cid) return { delivered: 0 }
    const rows = await s.db.query<{ id: number; customer_id: number | null; status: string; remaining: number; order_date: string }>(
      `SELECT v.id, v.customer_id, v.status, v.remaining, CONVERT(CHAR(10), t.order_date, 23) AS order_date
         FROM dbo.v_app_orders v JOIN dbo.tailoring_orders t ON t.id = v.id
        WHERE v.customer_id = @cid
          AND v.status <> 'CANCELLED'
          AND (v.status <> 'DELIVERED' OR v.remaining > 0)
        ORDER BY v.id`,
      { cid }
    )
    targets.push(...rows)
  } else {
    throw new AppError('بيانات التسليم غير مكتملة')
  }

  let delivered = 0
  let lastOrderId: number | null = null
  let lastCustomerId: number | null = null
  for (const o of targets) {
    const effDate = date < o.order_date ? o.order_date : date
    if (o.status === 'PENDING' || o.status === 'IN_PROGRESS' || o.remaining > 0) {
      await record('tailoring.complete', { id: o.id, date: effDate })
    }
    const after = await s.db.one<{ status: string }>('SELECT status FROM dbo.tailoring_orders WHERE id = @id', { id: o.id })
    if (after && after.status !== 'DELIVERED') {
      await record('tailoring.status', { id: o.id, status: 'DELIVERED', date: effDate })
    }
    delivered++
    lastOrderId = o.id
    lastCustomerId = o.customer_id
  }

  if (lastOrderId) return orderResult(s, lastOrderId, lastCustomerId)
  return { delivered }
}

async function saleResult(s: Services, saleId: number) {
  const sale = await s.sales.get(saleId)
  return {
    saleId: sale.id,
    invoiceNo: sale.invoice_no,
    revenue: sale.revenue / 100,
    cost: sale.cost / 100,
    profit: sale.profit / 100
  }
}

async function createSale(s: Services, msgId: string, p: Rec, record: Recorder): Promise<unknown> {
  const done = await s.db.one<{ id: number }>('SELECT id FROM dbo.sales WHERE app_msg_id = @m', { m: msgId })
  if (done) return saleResult(s, done.id)
  const rawLines = Array.isArray(p.lines) ? (p.lines as Rec[]) : []
  if (!rawLines.length) throw new AppError('الفاتورة مفيهاش أصناف')
  const lines = rawLines.map((l, i) => {
    const fabricId = Number(l.fabricId)
    if (!Number.isSafeInteger(fabricId) || fabricId <= 0) throw new AppError(`اختر القماش في السطر ${i + 1}`)
    const qty = centimeters(l.meters)
    if (!qty) throw new AppError(`اكتب عدد الأمتار في السطر ${i + 1}`)
    return {
      fabricId,
      qty,
      unitPrice: piasters(l.unitPrice, `سعر المتر في السطر ${i + 1}`)
    }
  })
  const sale = (await record('sales.create', {
    date: isoDate(p.date) ?? today(),
    customerName: str(p.customerName),
    customerPhone: str(p.customerPhone),
    notes: str(p.notes) ? `${str(p.notes)}`.slice(0, 1000) : 'من تطبيق الموبايل',
    lines,
    appMsgId: msgId
  })) as { id: number }
  return saleResult(s, sale.id)
}

async function reverseSale(s: Services, p: Rec, record: Recorder): Promise<unknown> {
  let saleId = Number(p.saleId)
  if (!Number.isSafeInteger(saleId) || saleId <= 0) {
    const sm = str(p.saleMsgId)
    const found = sm ? await s.db.one<{ id: number }>('SELECT id FROM dbo.sales WHERE app_msg_id = @m', { m: sm }) : null
    saleId = found?.id ?? 0
  }
  if (!saleId) throw new AppError('الفاتورة المطلوب إلغاؤها غير موجودة في السيستم')
  const existing = await s.db.one<{ reversed_by_id: number | null }>('SELECT reversed_by_id FROM dbo.sales WHERE id = @id', { id: saleId })
  if (!existing) throw new AppError('الفاتورة المطلوب إلغاؤها غير موجودة في السيستم')
  if (existing.reversed_by_id) return saleResult(s, existing.reversed_by_id)
  const rev = (await record('sales.reverse', {
    id: saleId,
    date: isoDate(p.date) ?? today(),
    reason: str(p.reason) ?? 'إلغاء من تطبيق الموبايل'
  })) as { id: number }
  return saleResult(s, rev.id)
}

async function saveExpenseCategory(s: Services, p: Rec, record: Recorder): Promise<{ id: number; name: string }> {
  const name = str(p.name)
  if (!name) throw new AppError('اسم البند مطلوب')
  const existing = await s.db.one<{ id: number; name: string }>('SELECT TOP 1 id, name FROM dbo.expense_categories WHERE name = @n', { n: name })
  if (existing) return existing
  const saved = (await record('categories.save', { name })) as { id: number; name: string }
  return saved
}

async function expenseResult(s: Services, expenseId: number) {
  const e = await s.expenses.get(expenseId)
  return { expenseId: e.id, expenseNo: e.expense_no, amount: e.amount / 100 }
}

async function createExpense(s: Services, msgId: string, p: Rec, record: Recorder): Promise<unknown> {
  const done = await s.db.one<{ id: number }>('SELECT id FROM dbo.expenses WHERE app_msg_id = @m', { m: msgId })
  if (done) return expenseResult(s, done.id)
  let categoryId = Number(p.categoryId)
  let catName = str(p.categoryName)
  if (!Number.isSafeInteger(categoryId) || categoryId <= 0) {
    if (!catName) throw new AppError('اختر بند المصروف')
    const cat = await saveExpenseCategory(s, { name: catName }, record)
    categoryId = cat.id
    catName = cat.name
  } else if (!catName) {
    const row = await s.db.one<{ name: string }>('SELECT name FROM dbo.expense_categories WHERE id = @id', { id: categoryId })
    catName = row?.name ?? null
  }
  const amount = piasters(p.amount, 'المبلغ')
  if (amount <= 0) throw new AppError('المبلغ يجب أن يكون أكبر من صفر')
  const exp = (await record('expenses.create', {
    categoryId,
    name: str(p.name) ?? catName ?? 'مصروف',
    amount,
    date: isoDate(p.date) ?? today(),
    notes: str(p.notes) ? `${str(p.notes)}`.slice(0, 1000) : 'من تطبيق الموبايل',
    appMsgId: msgId
  })) as { id: number }
  return expenseResult(s, exp.id)
}

async function reverseExpense(s: Services, p: Rec, record: Recorder): Promise<unknown> {
  let expenseId = Number(p.expenseId)
  if (!Number.isSafeInteger(expenseId) || expenseId <= 0) {
    const em = str(p.expenseMsgId)
    const found = em ? await s.db.one<{ id: number }>('SELECT id FROM dbo.expenses WHERE app_msg_id = @m', { m: em }) : null
    expenseId = found?.id ?? 0
  }
  if (!expenseId) throw new AppError('المصروف المطلوب إلغاؤه غير موجود في السيستم')
  const existing = await s.db.one<{ reversed_by_id: number | null }>('SELECT reversed_by_id FROM dbo.expenses WHERE id = @id', { id: expenseId })
  if (!existing) throw new AppError('المصروف المطلوب إلغاؤه غير موجود في السيستم')
  if (existing.reversed_by_id) return expenseResult(s, existing.reversed_by_id)
  const rev = (await record('expenses.reverse', {
    id: expenseId,
    date: isoDate(p.date) ?? today(),
    reason: str(p.reason) ?? 'إلغاء من تطبيق الموبايل'
  })) as { id: number }
  return expenseResult(s, rev.id)
}
