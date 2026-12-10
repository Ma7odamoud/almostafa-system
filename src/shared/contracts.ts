/**
 * Input contracts shared by UI and main process. Validated in the main process (zod) before any
 * service runs, so the database never receives malformed values.
 * Money = integer piasters, quantities = integer centimeters, dates = "YYYY-MM-DD".
 */
import { z } from 'zod'
import { isISODate } from './dates'

const date = z.string().refine(isISODate, 'تاريخ غير صحيح')
const optDate = date.nullish()
const id = z.number().int().positive()
const optId = id.nullish()
const money = z.number().int('المبلغ غير صحيح').min(0, 'المبلغ لا يمكن أن يكون سالباً').max(1e13)
const positiveMoney = z.number().int('المبلغ غير صحيح').positive('المبلغ يجب أن يكون أكبر من صفر').max(1e13)
const qty = z.number().int('الكمية غير صحيحة').positive('الكمية يجب أن تكون أكبر من صفر').max(1e7, 'الكمية أكبر من المعقول (الحد 100,000 متر)')
/** price per meter: at most 1,000,000 EGP */
const unitPrice = z.number().int('السعر غير صحيح').min(0, 'السعر لا يمكن أن يكون سالباً').max(1e8, 'سعر المتر أكبر من المعقول (الحد مليون جنيه)')
const text = (max: number) => z.string().trim().max(max, `الحد الأقصى ${max} حرف`)
const optText = (max: number) => text(max).nullish().transform((v) => (v ? v : null))
const reqText = (max: number, label: string) => text(max).min(1, `${label} مطلوب`)

export const PageInput = z.object({
  page: z.number().int().min(1).default(1),
  pageSize: z.number().int().min(5).max(500).default(50)
})

export const DateRangeInput = z.object({ from: date, to: date }).refine((r) => r.from <= r.to, 'تاريخ البداية بعد تاريخ النهاية')

// ---------------------------------------------------------------- inventory
export const FabricInput = z.object({
  sku: reqText(50, 'كود الصنف'),
  name: reqText(150, 'اسم القماش'),
  typeId: optId,
  typeName: optText(100),
  supplierId: optId,
  purchaseCost: money,
  sellPrice: money.nullish(),
  initialQty: z.number().int().min(0).default(0),
  lowStockQty: z.number().int().min(0).nullish(),
  notes: optText(1000),
  date: date
})
export type FabricInput = z.input<typeof FabricInput>

export const FabricUpdateInput = z.object({
  id,
  sku: reqText(50, 'كود الصنف'),
  name: reqText(150, 'اسم القماش'),
  typeId: optId,
  typeName: optText(100),
  supplierId: optId,
  purchaseCost: money,
  sellPrice: money.nullish(),
  lowStockQty: z.number().int().min(0).nullish(),
  notes: optText(1000),
  /** new on-hand quantity (cm); omitted = unchanged */
  stockQty: z.number().int().min(0).max(1e7, 'الحد 100,000 متر').nullish(),
  /** reason recorded when the change is booked as a count adjustment */
  stockReason: optText(500),
  date: date.optional()
})
export type FabricUpdateInput = z.input<typeof FabricUpdateInput>

export const FabricListInput = z.object({
  search: optText(100),
  typeId: optId,
  includeArchived: z.boolean().default(false),
  lowStockOnly: z.boolean().default(false)
})
export type FabricListInput = z.input<typeof FabricListInput>

export const StockAdjustInput = z.object({
  fabricId: id,
  /** counted physical quantity (cm); the system books the difference */
  countedQty: z.number().int().min(0),
  date,
  reason: reqText(500, 'سبب التسوية')
})
export type StockAdjustInput = z.input<typeof StockAdjustInput>

export const NamedInput = z.object({ id: optId, name: reqText(150, 'الاسم'), phone: optText(30), notes: optText(1000) })
export type NamedInput = z.input<typeof NamedInput>

/** A field left out keeps its saved value; an empty one clears it (older operations carry only name/phone/notes). */
const keepText = (max: number) =>
  text(max)
    .nullable()
    .optional()
    .transform((v) => (v === undefined ? undefined : v || null))

export const CustomerInput = z.object({
  id: optId,
  name: reqText(150, 'اسم العميل'),
  phone: optText(30),
  notes: optText(1000),
  /** the customer's number in the customers app */
  appId: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullish(),
  measurements: z.record(z.string(), z.union([z.string(), z.number()]).nullable()).nullish(),
  jacketNotes: keepText(1000),
  trouserNotes: keepText(1000),
  jacketTailor: keepText(150),
  trouserTailor: keepText(150),
  shirtTailor: keepText(150)
})
export type CustomerInput = z.input<typeof CustomerInput>

export const CustomerRemoveInput = z.object({
  ids: z.array(z.number().int().positive()).min(1, 'اختار عميل واحد على الأقل').max(500, 'امسح ٥٠٠ عميل بالكتير مرة واحدة')
})
export type CustomerRemoveInput = z.input<typeof CustomerRemoveInput>

export const CustomerMergeInput = z.object({
  keepId: z.number().int().positive(),
  ids: z.array(z.number().int().positive()).min(1).max(50)
})
export type CustomerMergeInput = z.input<typeof CustomerMergeInput>

export const CustomerListInput = PageInput.extend({ search: optText(100) })
export type CustomerListInput = z.input<typeof CustomerListInput>

// ---------------------------------------------------------------- purchases
export const PurchaseInput = z.object({
  supplierId: optId,
  date,
  notes: optText(1000),
  lines: z
    .array(z.object({ fabricId: id, qty, unitCost: unitPrice }))
    .min(1, 'أضف صنفاً واحداً على الأقل')
})
export type PurchaseInput = z.input<typeof PurchaseInput>

// ---------------------------------------------------------------- sales
export const SaleInput = z.object({
  date,
  customerId: optId,
  customerName: optText(150),
  customerPhone: optText(30),
  notes: optText(1000),
  lines: z
    .array(z.object({ fabricId: id, qty, unitPrice }))
    .min(1, 'أضف صنفاً واحداً على الأقل'),
  appMsgId: z.string().uuid().nullish()
})
export type SaleInput = z.input<typeof SaleInput>

export const ReverseInput = z.object({ id, date, reason: reqText(500, 'سبب الإلغاء') })
export type ReverseInput = z.input<typeof ReverseInput>

export const ListFilterInput = PageInput.extend({
  from: optDate,
  to: optDate,
  search: optText(100),
  fabricId: optId,
  typeId: optId,
  categoryId: optId,
  customerId: optId,
  status: optText(20),
  kind: optText(30)
})
export type ListFilterInput = z.input<typeof ListFilterInput>

// ---------------------------------------------------------------- tailoring
export const TailoringStatus = z.enum(['PENDING', 'IN_PROGRESS', 'COMPLETED', 'DELIVERED', 'CANCELLED'])
export type TailoringStatus = z.infer<typeof TailoringStatus>

export const TailoringItemInput = z
  .object({
    itemType: reqText(60, 'نوع القطعة'),
    fabricSource: z.enum(['STORE', 'CUSTOMER']).default('STORE'),
    fabricId: optId,
    /** customer's fabric: what it is (free text) */
    fabricName: optText(150),
    qty: qty.nullish(),
    price: money,
    tailorFee: money.default(0),
    notes: optText(500)
  })
  .refine((i) => i.fabricSource === 'CUSTOMER' || (i.fabricId && i.qty), 'اختر القماش من المخزن واكتب عدد الأمتار لكل قطعة')
export type TailoringItemInput = z.input<typeof TailoringItemInput>

/**
 * With items, the order's price, tailor fee, fabric lines and fabric source come from its items
 * (price = sum of item prices, tailor fee = sum of item fees, one reserved line per item from the shop).
 */
function fromItems(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw
  const o = raw as Record<string, unknown>
  if (!Array.isArray(o.items) || o.items.length === 0) return raw
  const items = o.items as Record<string, unknown>[]
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  const store = items.filter((i) => (i?.fabricSource ?? 'STORE') === 'STORE')
  return {
    ...o,
    suitPrice: items.reduce((a, i) => a + num(i?.price), 0),
    tailorFee: items.reduce((a, i) => a + num(i?.tailorFee), 0),
    fabricSource: store.length ? 'STORE' : 'CUSTOMER',
    lines: store.filter((i) => i?.fabricId && i?.qty).map((i) => ({ fabricId: i.fabricId, qty: i.qty })),
    description: o.description || [...new Set(items.map((i) => String(i?.itemType ?? '').trim()).filter(Boolean))].join(' + ') || null
  }
}

export const TailoringOrderInput = z.preprocess(
  fromItems,
  z
    .object({
      id: optId,
      customerId: optId,
      customerName: optText(150),
      customerPhone: optText(30),
      description: optText(300),
      fabricSource: z.enum(['STORE', 'CUSTOMER']),
      lines: z.array(z.object({ fabricId: id, qty })).default([]),
      items: z.array(TailoringItemInput).max(30, 'الحد الأقصى ٣٠ قطعة في الطلب').default([]),
      suitPrice: positiveMoney,
      tailorFee: money,
      extraCosts: money.default(0),
      orderDate: date,
      dueDate: optDate,
      measurements: optText(2000),
      notes: optText(1000),
      deposit: money.default(0),
      /** the message id when the order came from the customers app (recorded once) */
      appMsgId: z.string().uuid().nullish()
    })
    .refine((o) => o.fabricSource === 'CUSTOMER' || o.lines.length > 0, 'اختر القماش المستخدم من المخزن أو حدد أن القماش من العميل')
)
export type TailoringOrderInput = z.input<typeof TailoringOrderInput>

export const TailoringStatusInput = z.object({ id, status: z.enum(['IN_PROGRESS', 'COMPLETED', 'DELIVERED']), date })
export type TailoringStatusInput = z.input<typeof TailoringStatusInput>

export const TailoringCancelInput = z.object({
  id,
  date,
  reason: reqText(500, 'سبب الإلغاء'),
  /** what to do with fabric that was already cut */
  fabricAction: z.enum(['RETURN', 'WASTE']).default('RETURN'),
  /** tailor fee already paid / other sunk cost that becomes a loss */
  sunkCost: money.default(0),
  refundDeposit: z.boolean().default(true)
})
export type TailoringCancelInput = z.input<typeof TailoringCancelInput>

export const TailoringAdjustInput = z.object({
  id,
  date,
  revenueDelta: z.number().int(),
  tailoringCostDelta: z.number().int().default(0),
  note: reqText(500, 'سبب التسوية')
})
export type TailoringAdjustInput = z.input<typeof TailoringAdjustInput>

export const TailoringPaymentInput = z.object({
  id,
  date,
  kind: z.enum(['DEPOSIT', 'PAYMENT', 'REFUND']),
  amount: positiveMoney,
  note: optText(500),
  appMsgId: z.string().uuid().nullish()
})

/** "Complete" button: completed and fully paid in one step. */
export const TailoringCompleteInput = z.object({ id, date })
export type TailoringCompleteInput = z.input<typeof TailoringCompleteInput>
export type TailoringPaymentInput = z.input<typeof TailoringPaymentInput>

// ---------------------------------------------------------------- expenses
export const ExpenseInput = z.object({
  categoryId: id,
  name: reqText(150, 'بيان المصروف'),
  amount: positiveMoney,
  date,
  notes: optText(1000),
  appMsgId: z.string().uuid().nullish()
})
export type ExpenseInput = z.input<typeof ExpenseInput>

export const CategoryInput = z.object({ id: optId, name: reqText(100, 'اسم البند') })
export type CategoryInput = z.input<typeof CategoryInput>

// ---------------------------------------------------------------- reports
export const SeriesInput = z.object({
  from: date,
  to: date,
  bucket: z.enum(['day', 'week', 'month', 'year'])
})
export type SeriesInput = z.input<typeof SeriesInput>

export const TransactionsInput = ListFilterInput.extend({
  types: z.array(z.enum(['SALE', 'TAILORING', 'EXPENSE', 'PURCHASE', 'ADJUSTMENT', 'PAYMENT'])).nullish()
})
export type TransactionsInput = z.input<typeof TransactionsInput>
