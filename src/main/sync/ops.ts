/**
 * The operations that change data, by name (the same names the screens use).
 * The shop runs them through `recordOp` (effects + queue row in one transaction); the cloud runs the
 * very same function through `replayOp` when the operation arrives.
 */
import { today } from '@shared/dates'
import type { Services } from '../services'
import { AlreadyAppliedError, record, replay, type Allocation } from './context'

type OpFn = (s: Services, a: never) => Promise<unknown>

export const OPS = {
  'settings.set': (s, a: Record<string, string>) => s.settings.set(a),
  'fabrics.create': (s, a) => s.inventory.create(a),
  'fabrics.update': (s, a) => s.inventory.update(a),
  'fabrics.remove': (s, id: number) => s.inventory.remove(id),
  'fabrics.archive': (s, a: { id: number; archived: boolean }) => s.inventory.setArchived(a.id, a.archived),
  'fabrics.website': (s, a: { id: number; show: boolean }) => s.inventory.setOnWebsite(Number(a.id), !!a.show),
  'fabrics.adjust': (s, a) => s.inventory.adjust(a),
  'types.save': (s, a: { id?: number | null; name: string }) => s.inventory.saveType(a),
  'types.remove': (s, id: number) => s.inventory.deleteType(id),
  'suppliers.save': (s, a) => s.inventory.saveSupplier(a),
  'suppliers.archive': (s, a: { id: number; archived: boolean }) => s.inventory.archiveSupplier(a.id, a.archived),
  'customers.save': (s, a) => s.customers.save(a),
  'customers.remove': (s, a) => s.customers.remove(a),
  'customers.merge': (s, a) => s.customers.merge(a),
  'purchases.create': (s, a) => s.purchases.create(a),
  'purchases.reverse': (s, a) => s.purchases.reverse(a),
  'sales.create': (s, a) => s.sales.create(a),
  'sales.reverse': (s, a) => s.sales.reverse(a),
  'tailoring.save': (s, a) => s.tailoring.save(a),
  'tailoring.status': (s, a) => s.tailoring.setStatus(a),
  'tailoring.complete': (s, a) => s.tailoring.completeAndPay(a),
  'tailoring.cancel': (s, a) => s.tailoring.cancel(a),
  'tailoring.adjust': (s, a) => s.tailoring.adjust(a),
  'tailoring.payment': (s, a) => s.tailoring.addPayment(a),
  'expenses.create': (s, a) => s.expenses.create(a),
  'expenses.reverse': (s, a) => s.expenses.reverse(a),
  'categories.save': (s, a) => s.expenses.saveCategory(a),
  'categories.archive': (s, a: { id: number; archived: boolean }) => s.expenses.archiveCategory(a.id, a.archived)
} satisfies Record<string, OpFn>

export type OpKind = keyof typeof OPS

export function isOpKind(kind: string): kind is OpKind {
  return Object.prototype.hasOwnProperty.call(OPS, kind)
}

function runOp(s: Services, kind: OpKind, payload: unknown): Promise<unknown> {
  return (OPS[kind] as (s: Services, a: unknown) => Promise<unknown>)(s, payload)
}

/** The business day of an operation: its own date field when it has one, otherwise today. */
export function opBusinessDate(payload: unknown): string {
  const p = payload as Record<string, unknown> | null
  for (const k of ['date', 'orderDate']) {
    const v = p && typeof p === 'object' ? p[k] : undefined
    if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return v
  }
  return today()
}

/** Shop computer: run an operation and put it in the queue, in the same transaction. */
export function recordOp(s: Services, kind: OpKind, payload: unknown, device: string, appVersion?: string): Promise<unknown> {
  return record({ kind, payload, businessDate: opBusinessDate(payload), device, appVersion }, () => runOp(s, kind, payload))
}

/** One row of the shop's queue, as it is sent to the cloud. */
export interface QueuedOp {
  seq: number
  opId: string
  kind: string
  payload: unknown
  businessDate: string
  recordedAt: string
  allocations: Allocation[]
  device: string
  appVersion: string | null
}

export async function readQueue(s: Services, state: 'PENDING' | 'SENT' | 'CONFLICT' | 'DROPPED' = 'PENDING', limit = 100): Promise<QueuedOp[]> {
  const rows = await s.db.query<{
    seq: number
    op_id: string
    kind: string
    payload: string
    business_date: string
    recorded_at: string
    allocations: string | null
    device: string | null
    app_version: string | null
  }>(
    `SELECT TOP (@n) seq, CONVERT(VARCHAR(36), op_id) AS op_id, kind, payload, CONVERT(CHAR(10), business_date, 23) AS business_date,
            CONVERT(CHAR(19), recorded_at, 120) AS recorded_at, allocations, device, app_version
       FROM dbo.sync_op_queue WHERE state = @st ORDER BY seq`,
    { n: limit, st: state }
  )
  return rows.map((r) => ({
    seq: r.seq,
    opId: r.op_id.toLowerCase(),
    kind: r.kind,
    payload: JSON.parse(r.payload),
    businessDate: r.business_date,
    recordedAt: r.recorded_at,
    allocations: r.allocations ? (JSON.parse(r.allocations) as Allocation[]) : [],
    device: r.device ?? 'SHOP',
    appVersion: r.app_version
  }))
}

export type ReplayOutcome = { status: 'applied'; notices: string[] } | { status: 'duplicate' }

/**
 * Cloud side: apply one shop operation with the shop's ids. An operation already applied is not applied
 * again. Business-rule failures are thrown (they become conflicts).
 */
export async function replayOp(s: Services, op: QueuedOp): Promise<ReplayOutcome> {
  if (!isOpKind(op.kind)) throw new Error(`نوع عملية غير معروف: ${op.kind}`)
  const kind = op.kind
  try {
    const notices: string[] = []
    await replay(
      { opId: op.opId, kind, payload: op.payload, businessDate: op.businessDate, recordedAt: op.recordedAt, device: op.device, appVersion: op.appVersion ?? undefined },
      op.allocations,
      () => runOp(s, kind, op.payload),
      notices
    )
    return { status: 'applied', notices }
  } catch (e) {
    if (e instanceof AlreadyAppliedError) return { status: 'duplicate' }
    // two senders racing on the same operation: the second insert of the op id fails → it was applied once
    const msg = (e as Error).message ?? ''
    if (/sync_applied_ops|PK_sync_applied_ops/.test(msg)) return { status: 'duplicate' }
    throw e
  }
}
