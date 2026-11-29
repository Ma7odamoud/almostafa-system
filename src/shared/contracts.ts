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
    .min(1, 'أضف صنفاً واحداً على الأقل')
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
  status: optText(20),
  kind: optText(30)
})
export type ListFilterInput = z.input<typeof ListFilterInput>

// ---------------------------------------------------------------- tailoring
export const TailoringStatus = z.enum(['PENDING', 'IN_PROGRESS', 'COMPLETED', 'DELIVERED', 'CANCELLED'])
export type TailoringStatus = z.infer<typeof TailoringStatus>

export const TailoringOrderInput = z
  .object({
    id: optId,
    customerId: optId,
    customerName: optText(150),
    customerPhone: optText(30),
    description: optText(300),
    fabricSource: z.enum(['STORE', 'CUSTOMER']),
    lines: z.array(z.object({ fabricId: id, qty })).default([]),
    suitPrice: positiveMoney,
    tailorFee: money,
    extraCosts: money.default(0),
    orderDate: date,
    dueDate: optDate,
    measurements: optText(2000),
    notes: optText(1000),
    deposit: money.default(0)
  })
  .refine((o) => o.fabricSource === 'CUSTOMER' || o.lines.length > 0, 'اختر القماش المستخدم من المخزن أو حدد أن القماش من العميل')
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
  note: optText(500)
})
export type TailoringPaymentInput = z.input<typeof TailoringPaymentInput>

// ---------------------------------------------------------------- expenses
export const ExpenseInput = z.object({
  categoryId: id,
  name: reqText(150, 'بيان المصروف'),
  amount: positiveMoney,
  date,
  notes: optText(1000)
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
