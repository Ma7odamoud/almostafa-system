/** Result shapes returned by the main process. Money = piasters, quantities = cm. */

export interface Paged<T> {
  rows: T[]
  total: number
  page: number
  pageSize: number
}

export interface Fabric {
  id: number
  sku: string
  name: string
  type_id: number | null
  type_name: string | null
  supplier_id: number | null
  supplier_name: string | null
  last_purchase_cost: number
  default_sell_price: number | null
  initial_qty: number
  stock_qty: number
  stock_value: number
  reserved_qty: number
  available_qty: number
  /** weighted average cost per meter (piasters/m) */
  avg_cost: number
  low_stock_qty: number | null
  is_low: boolean
  is_archived: boolean
  /** listed on the website (it reads price and available meters live from the cloud) */
  show_on_website: boolean
  notes: string | null
  has_history: boolean
  /** only an opening balance so far: quantity edits correct the opening, and the fabric may be deleted */
  can_delete: boolean
  created_at: string
}

export interface StockMovement {
  id: number
  fabric_id: number
  fabric_name?: string
  business_date: string
  created_at: string
  kind: string
  qty_delta: number
  value_delta: number
  ref_type: string | null
  ref_id: number | null
  ref_no: string | null
  qty_after: number
  value_after: number
  note: string | null
}

export interface Lookup {
  id: number
  name: string
  phone?: string | null
  notes?: string | null
  is_archived?: boolean
  is_system?: boolean
  usage?: number
}

export interface PurchaseLine {
  id: number
  fabric_id: number
  fabric_name: string
  sku: string
  qty: number
  unit_cost: number
  line_total: number
}

export interface Purchase {
  id: number
  purchase_no: string
  supplier_id: number | null
  supplier_name: string | null
  business_date: string
  created_at: string
  total_qty: number
  total: number
  reversal_of_id: number | null
  reversed_by_id: number | null
  reversal_reason: string | null
  notes: string | null
  lines?: PurchaseLine[]
}

export interface SaleLine {
  id: number
  fabric_id: number
  fabric_name: string
  sku: string
  type_name: string | null
  qty: number
  unit_price: number
  unit_cost: number
  revenue: number
  cost: number
  profit: number
}

export interface Sale {
  id: number
  invoice_no: string
  customer_id: number | null
  customer_name: string | null
  customer_phone: string | null
  business_date: string
  created_at: string
  total_qty: number
  revenue: number
  cost: number
  profit: number
  reversal_of_id: number | null
  reversal_of_no: string | null
  reversed_by_id: number | null
  reversed_by_no: string | null
  reversal_reason: string | null
  notes: string | null
  source?: 'SALE' | 'TAILORING'
  tailoring_order_id?: number | null
  fabric_names?: string
  lines?: SaleLine[]
}

export type TailoringStatus = 'PENDING' | 'IN_PROGRESS' | 'COMPLETED' | 'DELIVERED' | 'CANCELLED'

export interface TailoringLine {
  id: number
  fabric_id: number
  fabric_name: string
  sku: string
  qty: number
  state: 'RESERVED' | 'CONSUMED' | 'RETURNED' | 'WASTED' | 'RELEASED'
  unit_cost: number | null
  cost: number | null
  /** cost if consumed now (for reserved lines) */
  estimated_cost: number
  consumed_date: string | null
}

export interface TailoringEntry {
  id: number
  business_date: string
  created_at: string
  kind: 'RECOGNITION' | 'ADJUSTMENT' | 'CANCEL_LOSS'
  revenue: number
  fabric_cost: number
  tailoring_cost: number
  profit: number
  note: string | null
}

export interface TailoringPayment {
  id: number
  business_date: string
  created_at: string
  kind: 'DEPOSIT' | 'PAYMENT' | 'REFUND'
  amount: number
  note: string | null
}

/** One garment of a tailoring order (two suits with different fabrics = two items). */
export interface TailoringItem {
  id: number
  item_type: string
  fabric_source: 'STORE' | 'CUSTOMER'
  fabric_id: number | null
  fabric_name: string | null
  sku: string | null
  qty: number | null
  price: number
  tailor_fee: number
  notes: string | null
  line_state: string | null
}

/** A customer with measurements and the totals of the tailoring orders. */
/** What a customer delete did: customers with invoices or tailoring orders are kept. */
export interface CustomerRemoveResult {
  deleted: number[]
  kept: { id: number; name: string; reason: string }[]
}

/** Customers with the same name, suggested for merging. */
export interface CustomerDuplicateGroup {
  name: string
  customers: Customer[]
}

export interface Customer {
  id: number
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
  created_at: string
  orders: number
  open_orders: number
  total: number
  paid: number
  remaining: number
  last_order: string | null
}

export interface TailoringOrder {
  id: number
  order_no: string
  customer_id: number | null
  customer_name: string | null
  customer_phone: string | null
  description: string | null
  fabric_source: 'STORE' | 'CUSTOMER'
  suit_price: number
  tailor_fee: number
  extra_costs: number
  status: TailoringStatus
  order_date: string
  due_date: string | null
  started_date: string | null
  completed_date: string | null
  delivered_date: string | null
  cancelled_date: string | null
  cancel_reason: string | null
  measurements: string | null
  notes: string | null
  /** actual (consumed) or estimated fabric cost */
  fabric_cost: number
  fabric_cost_is_estimate: boolean
  fabric_qty: number
  /** recognized profit incl. adjustments, or projected profit when not yet recognized */
  profit: number
  profit_is_projected: boolean
  paid: number
  remaining: number
  fabric_names?: string
  /** recorded from the customers app */
  from_app?: number
  item_count?: number
  item_types?: string | null
  customer_open_orders?: number
  customer_remaining?: number
  items?: TailoringItem[]
  lines?: TailoringLine[]
  entries?: TailoringEntry[]
  payments?: TailoringPayment[]
}

export interface Expense {
  id: number
  expense_no: string
  category_id: number
  category_name: string
  name: string
  amount: number
  business_date: string
  created_at: string
  reversal_of_id: number | null
  reversed_by_id: number | null
  reversal_reason: string | null
  notes: string | null
}

/** Complete P&L for a date range — the single definition used by dashboard, reports and exports. */
export interface FinancialSummary {
  from: string
  to: string
  // fabric sales
  salesCount: number
  salesQty: number
  salesRevenue: number
  salesCost: number
  salesProfit: number
  // tailoring (recognized)
  tailoringCount: number
  tailoringRevenue: number
  tailoringFabricCost: number
  tailoringCost: number
  tailoringProfit: number
  tailoringFabricQty: number
  // operating expenses
  expensesCount: number
  expenses: number
  // inventory count adjustments (gain + / loss −)
  inventoryAdjustments: number
  // totals
  totalRevenue: number
  netProfit: number
  // informational (not part of P&L)
  purchasesTotal: number
  customerPayments: number
}

export interface SeriesPoint {
  bucket: string
  salesRevenue: number
  salesProfit: number
  tailoringRevenue: number
  tailoringProfit: number
  expenses: number
  inventoryAdjustments: number
  totalRevenue: number
  netProfit: number
  salesQty: number
}

export interface FabricPerformance {
  fabric_id: number
  sku: string
  name: string
  type_name: string | null
  sold_qty: number
  revenue: number
  cost: number
  profit: number
  tailoring_qty: number
  tailoring_cost: number
  margin: number
}

export interface FabricRankingRow {
  fabric_id: number
  sku: string
  name: string
  type_name: string | null
  sold_qty: number
  tailoring_qty: number
  total_qty: number
  operations_count: number
  sale_ops: number
  tailoring_ops: number
  total_revenue: number
  sale_revenue: number
  tailoring_cost: number
  profit: number
  remaining_stock: number
  stock_qty: number
  reserved_qty: number
}

export interface CategoryTotal {
  category_id: number
  name: string
  amount: number
  count: number
}

export interface TailoringPerformance {
  recognizedCount: number
  revenue: number
  fabricCost: number
  tailoringCost: number
  profit: number
  avgProfit: number
  openCount: number
  openValue: number
  wipFabricValue: number
  cancelledCount: number
}

export interface InventorySnapshot {
  fabricCount: number
  totalQty: number
  totalValue: number
  reservedQty: number
  lowStockCount: number
  wipFabricValue: number
}

export interface Dashboard {
  month: FinancialSummary
  inventory: InventorySnapshot
  lowStock: Fabric[]
  dueOrders: TailoringOrder[]
  openOrdersCount: number
  pendingDeposits: {
    amount: number
    remaining: number
    orderCount: number
    depositOrderCount: number
    undatedCount: number
    undatedRemaining: number
  }
}

export type TransactionType = 'SALE' | 'TAILORING' | 'EXPENSE' | 'PURCHASE' | 'ADJUSTMENT' | 'PAYMENT'

export interface TransactionRow {
  type: TransactionType
  sub_kind: string
  id: number
  doc_id: number
  doc_no: string
  business_date: string
  created_at: string
  description: string
  amount: number
  cost: number
  profit: number
  is_reversal: boolean
  is_reversed: boolean
}

export interface BackupInfo {
  file: string
  path: string
  kind: 'AUTO' | 'MANUAL' | 'SAFETY' | 'IMPORTED'
  size: number
  created: string
}

export interface HealthIssue {
  level: 'error' | 'warning'
  message: string
}

export interface HealthReport {
  ok: boolean
  checkedAt: string
  issues: HealthIssue[]
  stats: { fabrics: number; movements: number; sales: number; orders: number; expenses: number }
}

export interface AppStatus {
  connected: boolean
  error: string | null
  /** local = shop computer on its own SQL Server; cloud = home computer on the cloud database (view only for now) */
  mode: 'local' | 'cloud'
  viewOnly: boolean
  server: string
  database: string
  schemaVersion: number | null
  lastBackup: string | null
  backupDir: string
  mirrorDir: string | null
  shopName: string
  weekStart: number
  /** Shop computer with sync started: what is still waiting for the cloud. Null when the sync is not on. */
  sync: { pending: number; conflict: number; online: boolean | null; lastError: string | null } | null
}
