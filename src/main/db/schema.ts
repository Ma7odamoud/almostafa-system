/**
 * Versioned schema migrations for SQL Server.
 * Each migration is a list of batches (a CREATE TRIGGER must be alone in its batch).
 *
 * Units: money = BIGINT piasters, quantities = BIGINT centimeters, prices = piasters per meter.
 */
import type { Database } from './sqlserver'

export interface Migration {
  version: number
  name: string
  batches: string[]
}

const T = (msg: string) => `THROW 50001, N'${msg}', 1;`

/** Table whose rows can never be updated or deleted once written (pure ledger). */
const ledgerLock = (table: string, label: string) => [
  `CREATE TRIGGER dbo.trg_${table}_no_update ON dbo.${table} INSTEAD OF UPDATE AS BEGIN SET NOCOUNT ON; ${T(`لا يمكن تعديل ${label} بعد تسجيله. استخدم قيد تصحيح.`)} END`,
  `CREATE TRIGGER dbo.trg_${table}_no_delete ON dbo.${table} INSTEAD OF DELETE AS BEGIN SET NOCOUNT ON; ${T(`لا يمكن حذف ${label}. السجلات المالية محمية.`)} END`
]

/** Document header: only the reversal link and notes may change; never deleted. */
const documentLock = (table: string, label: string, frozenCols: string[]) => [
  `CREATE TRIGGER dbo.trg_${table}_no_delete ON dbo.${table} INSTEAD OF DELETE AS BEGIN SET NOCOUNT ON; ${T(`لا يمكن حذف ${label}. استخدم الإلغاء العكسي.`)} END`,
  `CREATE TRIGGER dbo.trg_${table}_guard ON dbo.${table} AFTER UPDATE AS
   BEGIN
     SET NOCOUNT ON;
     IF ${frozenCols.map((c) => `UPDATE(${c})`).join(' OR ')}
       ${T(`لا يمكن تعديل بيانات ${label} المالية بعد تسجيلها. استخدم الإلغاء العكسي.`)}
     IF EXISTS (SELECT 1 FROM inserted i JOIN deleted d ON d.id = i.id
                WHERE d.reversed_by_id IS NOT NULL AND (i.reversed_by_id IS NULL OR i.reversed_by_id <> d.reversed_by_id))
       ${T(`تم إلغاء ${label} من قبل`)}
   END`
]

export const MIGRATIONS: Migration[] = [
  {
    version: 1,
    name: 'initial schema',
    batches: [
      `CREATE TABLE dbo.settings (
         k NVARCHAR(100) NOT NULL CONSTRAINT PK_settings PRIMARY KEY,
         v NVARCHAR(MAX) NOT NULL)`,

      `CREATE TABLE dbo.fabric_types (
         id INT IDENTITY(1,1) CONSTRAINT PK_fabric_types PRIMARY KEY,
         name NVARCHAR(100) NOT NULL CONSTRAINT UQ_fabric_types_name UNIQUE,
         created_at DATETIME2(0) NOT NULL CONSTRAINT DF_fabric_types_created DEFAULT SYSDATETIME())`,

      `CREATE TABLE dbo.suppliers (
         id INT IDENTITY(1,1) CONSTRAINT PK_suppliers PRIMARY KEY,
         name NVARCHAR(150) NOT NULL,
         phone NVARCHAR(30) NULL,
         notes NVARCHAR(1000) NULL,
         is_archived BIT NOT NULL CONSTRAINT DF_suppliers_arch DEFAULT 0,
         created_at DATETIME2(0) NOT NULL CONSTRAINT DF_suppliers_created DEFAULT SYSDATETIME())`,

      `CREATE TABLE dbo.customers (
         id INT IDENTITY(1,1) CONSTRAINT PK_customers PRIMARY KEY,
         name NVARCHAR(150) NOT NULL,
         phone NVARCHAR(30) NULL,
         notes NVARCHAR(1000) NULL,
         created_at DATETIME2(0) NOT NULL CONSTRAINT DF_customers_created DEFAULT SYSDATETIME())`,
      `CREATE INDEX IX_customers_name ON dbo.customers(name)`,
      `CREATE INDEX IX_customers_phone ON dbo.customers(phone)`,

      `CREATE TABLE dbo.fabrics (
         id INT IDENTITY(1,1) CONSTRAINT PK_fabrics PRIMARY KEY,
         sku NVARCHAR(50) NOT NULL CONSTRAINT UQ_fabrics_sku UNIQUE,
         name NVARCHAR(150) NOT NULL,
         type_id INT NULL CONSTRAINT FK_fabrics_type REFERENCES dbo.fabric_types(id),
         supplier_id INT NULL CONSTRAINT FK_fabrics_supplier REFERENCES dbo.suppliers(id),
         last_purchase_cost BIGINT NOT NULL CONSTRAINT DF_fabrics_lpc DEFAULT 0,
         default_sell_price BIGINT NULL,
         initial_qty BIGINT NOT NULL CONSTRAINT DF_fabrics_init DEFAULT 0,
         stock_qty BIGINT NOT NULL CONSTRAINT DF_fabrics_qty DEFAULT 0,
         stock_value BIGINT NOT NULL CONSTRAINT DF_fabrics_val DEFAULT 0,
         reserved_qty BIGINT NOT NULL CONSTRAINT DF_fabrics_res DEFAULT 0,
         low_stock_qty BIGINT NULL,
         is_archived BIT NOT NULL CONSTRAINT DF_fabrics_arch DEFAULT 0,
         notes NVARCHAR(1000) NULL,
         created_at DATETIME2(0) NOT NULL CONSTRAINT DF_fabrics_created DEFAULT SYSDATETIME(),
         updated_at DATETIME2(0) NOT NULL CONSTRAINT DF_fabrics_updated DEFAULT SYSDATETIME(),
         CONSTRAINT CK_fabrics_prices CHECK (last_purchase_cost >= 0 AND (default_sell_price IS NULL OR default_sell_price >= 0) AND initial_qty >= 0),
         CONSTRAINT CK_fabrics_stock CHECK (stock_qty >= 0 AND stock_value >= 0 AND reserved_qty >= 0 AND (stock_qty > 0 OR stock_value = 0)))`,
      `CREATE INDEX IX_fabrics_name ON dbo.fabrics(name)`,
      `CREATE INDEX IX_fabrics_type ON dbo.fabrics(type_id)`,

      // ---------------------------------------------------------------- inventory ledger
      `CREATE TABLE dbo.stock_movements (
         id BIGINT IDENTITY(1,1) CONSTRAINT PK_stock_movements PRIMARY KEY,
         fabric_id INT NOT NULL CONSTRAINT FK_sm_fabric REFERENCES dbo.fabrics(id),
         business_date DATE NOT NULL,
         created_at DATETIME2(0) NOT NULL CONSTRAINT DF_sm_created DEFAULT SYSDATETIME(),
         kind VARCHAR(30) NOT NULL CONSTRAINT CK_sm_kind CHECK (kind IN
           ('OPENING','PURCHASE','PURCHASE_REVERSAL','SALE','SALE_REVERSAL','TAILORING_CONSUME','TAILORING_RETURN','ADJUSTMENT')),
         qty_delta BIGINT NOT NULL CONSTRAINT CK_sm_qty CHECK (qty_delta <> 0),
         value_delta BIGINT NOT NULL,
         ref_type VARCHAR(30) NULL,
         ref_id INT NULL,
         qty_after BIGINT NOT NULL,
         value_after BIGINT NOT NULL,
         note NVARCHAR(500) NULL)`,
      `CREATE INDEX IX_sm_fabric ON dbo.stock_movements(fabric_id, id)`,
      `CREATE INDEX IX_sm_date ON dbo.stock_movements(business_date) INCLUDE (kind, fabric_id, qty_delta, value_delta)`,
      `CREATE INDEX IX_sm_ref ON dbo.stock_movements(ref_type, ref_id)`,

      // ---------------------------------------------------------------- purchases
      `CREATE TABLE dbo.purchases (
         id INT IDENTITY(1,1) CONSTRAINT PK_purchases PRIMARY KEY,
         purchase_no AS ('P-' + RIGHT('000000' + CAST(id AS VARCHAR(10)), 6)) PERSISTED,
         supplier_id INT NULL CONSTRAINT FK_purchases_supplier REFERENCES dbo.suppliers(id),
         business_date DATE NOT NULL,
         created_at DATETIME2(0) NOT NULL CONSTRAINT DF_purchases_created DEFAULT SYSDATETIME(),
         total_qty BIGINT NOT NULL,
         total BIGINT NOT NULL,
         reversal_of_id INT NULL CONSTRAINT FK_purchases_rev REFERENCES dbo.purchases(id),
         reversed_by_id INT NULL CONSTRAINT FK_purchases_revby REFERENCES dbo.purchases(id),
         reversal_reason NVARCHAR(500) NULL,
         notes NVARCHAR(1000) NULL)`,
      `CREATE INDEX IX_purchases_date ON dbo.purchases(business_date)`,
      `CREATE UNIQUE INDEX UX_purchases_reversal ON dbo.purchases(reversal_of_id) WHERE reversal_of_id IS NOT NULL`,
      `CREATE TABLE dbo.purchase_lines (
         id INT IDENTITY(1,1) CONSTRAINT PK_purchase_lines PRIMARY KEY,
         purchase_id INT NOT NULL CONSTRAINT FK_pl_purchase REFERENCES dbo.purchases(id),
         fabric_id INT NOT NULL CONSTRAINT FK_pl_fabric REFERENCES dbo.fabrics(id),
         qty BIGINT NOT NULL CONSTRAINT CK_pl_qty CHECK (qty <> 0),
         unit_cost BIGINT NOT NULL CONSTRAINT CK_pl_cost CHECK (unit_cost >= 0),
         line_total BIGINT NOT NULL)`,
      `CREATE INDEX IX_pl_purchase ON dbo.purchase_lines(purchase_id)`,
      `CREATE INDEX IX_pl_fabric ON dbo.purchase_lines(fabric_id)`,

      // ---------------------------------------------------------------- fabric sales
      `CREATE TABLE dbo.sales (
         id INT IDENTITY(1,1) CONSTRAINT PK_sales PRIMARY KEY,
         invoice_no AS ('S-' + RIGHT('000000' + CAST(id AS VARCHAR(10)), 6)) PERSISTED,
         customer_id INT NULL CONSTRAINT FK_sales_customer REFERENCES dbo.customers(id),
         customer_name NVARCHAR(150) NULL,
         customer_phone NVARCHAR(30) NULL,
         business_date DATE NOT NULL,
         created_at DATETIME2(0) NOT NULL CONSTRAINT DF_sales_created DEFAULT SYSDATETIME(),
         total_qty BIGINT NOT NULL,
         revenue BIGINT NOT NULL,
         cost BIGINT NOT NULL,
         profit BIGINT NOT NULL,
         reversal_of_id INT NULL CONSTRAINT FK_sales_rev REFERENCES dbo.sales(id),
         reversed_by_id INT NULL CONSTRAINT FK_sales_revby REFERENCES dbo.sales(id),
         reversal_reason NVARCHAR(500) NULL,
         notes NVARCHAR(1000) NULL,
         CONSTRAINT CK_sales_profit CHECK (profit = revenue - cost))`,
      `CREATE INDEX IX_sales_date ON dbo.sales(business_date) INCLUDE (revenue, cost, profit, total_qty, reversal_of_id)`,
      `CREATE UNIQUE INDEX UX_sales_reversal ON dbo.sales(reversal_of_id) WHERE reversal_of_id IS NOT NULL`,
      `CREATE TABLE dbo.sale_lines (
         id INT IDENTITY(1,1) CONSTRAINT PK_sale_lines PRIMARY KEY,
         sale_id INT NOT NULL CONSTRAINT FK_sl_sale REFERENCES dbo.sales(id),
         fabric_id INT NOT NULL CONSTRAINT FK_sl_fabric REFERENCES dbo.fabrics(id),
         qty BIGINT NOT NULL CONSTRAINT CK_sl_qty CHECK (qty <> 0),
         unit_price BIGINT NOT NULL CONSTRAINT CK_sl_price CHECK (unit_price >= 0),
         unit_cost BIGINT NOT NULL,
         revenue BIGINT NOT NULL,
         cost BIGINT NOT NULL,
         profit BIGINT NOT NULL,
         CONSTRAINT CK_sl_profit CHECK (profit = revenue - cost))`,
      `CREATE INDEX IX_sl_sale ON dbo.sale_lines(sale_id)`,
      `CREATE INDEX IX_sl_fabric ON dbo.sale_lines(fabric_id) INCLUDE (sale_id, qty, revenue, cost, profit)`,

      // ---------------------------------------------------------------- tailoring
      `CREATE TABLE dbo.tailoring_orders (
         id INT IDENTITY(1,1) CONSTRAINT PK_tailoring_orders PRIMARY KEY,
         order_no AS ('T-' + RIGHT('000000' + CAST(id AS VARCHAR(10)), 6)) PERSISTED,
         customer_id INT NULL CONSTRAINT FK_to_customer REFERENCES dbo.customers(id),
         customer_name NVARCHAR(150) NULL,
         customer_phone NVARCHAR(30) NULL,
         description NVARCHAR(300) NULL,
         fabric_source VARCHAR(10) NOT NULL CONSTRAINT CK_to_source CHECK (fabric_source IN ('STORE','CUSTOMER')),
         suit_price BIGINT NOT NULL CONSTRAINT CK_to_price CHECK (suit_price > 0),
         tailor_fee BIGINT NOT NULL CONSTRAINT CK_to_fee CHECK (tailor_fee >= 0),
         extra_costs BIGINT NOT NULL CONSTRAINT CK_to_extra CHECK (extra_costs >= 0),
         status VARCHAR(15) NOT NULL CONSTRAINT CK_to_status CHECK (status IN ('PENDING','IN_PROGRESS','COMPLETED','DELIVERED','CANCELLED')),
         order_date DATE NOT NULL,
         due_date DATE NULL,
         started_date DATE NULL,
         completed_date DATE NULL,
         delivered_date DATE NULL,
         cancelled_date DATE NULL,
         cancel_reason NVARCHAR(500) NULL,
         measurements NVARCHAR(2000) NULL,
         notes NVARCHAR(1000) NULL,
         created_at DATETIME2(0) NOT NULL CONSTRAINT DF_to_created DEFAULT SYSDATETIME(),
         updated_at DATETIME2(0) NOT NULL CONSTRAINT DF_to_updated DEFAULT SYSDATETIME())`,
      `CREATE INDEX IX_to_status ON dbo.tailoring_orders(status, due_date)`,
      `CREATE INDEX IX_to_order_date ON dbo.tailoring_orders(order_date)`,
      `CREATE INDEX IX_to_completed ON dbo.tailoring_orders(completed_date)`,

      `CREATE TABLE dbo.tailoring_fabric_lines (
         id INT IDENTITY(1,1) CONSTRAINT PK_tfl PRIMARY KEY,
         order_id INT NOT NULL CONSTRAINT FK_tfl_order REFERENCES dbo.tailoring_orders(id),
         fabric_id INT NOT NULL CONSTRAINT FK_tfl_fabric REFERENCES dbo.fabrics(id),
         qty BIGINT NOT NULL CONSTRAINT CK_tfl_qty CHECK (qty > 0),
         state VARCHAR(10) NOT NULL CONSTRAINT CK_tfl_state CHECK (state IN ('RESERVED','CONSUMED','RETURNED','WASTED','RELEASED')),
         unit_cost BIGINT NULL,
         cost BIGINT NULL,
         consumed_date DATE NULL)`,
      `CREATE INDEX IX_tfl_order ON dbo.tailoring_fabric_lines(order_id)`,
      `CREATE INDEX IX_tfl_fabric ON dbo.tailoring_fabric_lines(fabric_id, state) INCLUDE (qty)`,

      `CREATE TABLE dbo.tailoring_entries (
         id INT IDENTITY(1,1) CONSTRAINT PK_tailoring_entries PRIMARY KEY,
         order_id INT NOT NULL CONSTRAINT FK_te_order REFERENCES dbo.tailoring_orders(id),
         business_date DATE NOT NULL,
         created_at DATETIME2(0) NOT NULL CONSTRAINT DF_te_created DEFAULT SYSDATETIME(),
         kind VARCHAR(15) NOT NULL CONSTRAINT CK_te_kind CHECK (kind IN ('RECOGNITION','ADJUSTMENT','CANCEL_LOSS')),
         revenue BIGINT NOT NULL,
         fabric_cost BIGINT NOT NULL,
         tailoring_cost BIGINT NOT NULL,
         profit BIGINT NOT NULL,
         note NVARCHAR(500) NULL,
         CONSTRAINT CK_te_profit CHECK (profit = revenue - fabric_cost - tailoring_cost))`,
      `CREATE INDEX IX_te_date ON dbo.tailoring_entries(business_date) INCLUDE (kind, order_id, revenue, fabric_cost, tailoring_cost, profit)`,
      `CREATE INDEX IX_te_order ON dbo.tailoring_entries(order_id)`,
      `CREATE UNIQUE INDEX UX_te_recognition ON dbo.tailoring_entries(order_id) WHERE kind = 'RECOGNITION'`,

      `CREATE TABLE dbo.tailoring_payments (
         id INT IDENTITY(1,1) CONSTRAINT PK_tailoring_payments PRIMARY KEY,
         order_id INT NOT NULL CONSTRAINT FK_tp_order REFERENCES dbo.tailoring_orders(id),
         business_date DATE NOT NULL,
         created_at DATETIME2(0) NOT NULL CONSTRAINT DF_tp_created DEFAULT SYSDATETIME(),
         kind VARCHAR(10) NOT NULL CONSTRAINT CK_tp_kind CHECK (kind IN ('DEPOSIT','PAYMENT','REFUND')),
         amount BIGINT NOT NULL CONSTRAINT CK_tp_amount CHECK (amount <> 0),
         note NVARCHAR(500) NULL)`,
      `CREATE INDEX IX_tp_order ON dbo.tailoring_payments(order_id)`,
      `CREATE INDEX IX_tp_date ON dbo.tailoring_payments(business_date) INCLUDE (amount)`,

      // ---------------------------------------------------------------- expenses
      `CREATE TABLE dbo.expense_categories (
         id INT IDENTITY(1,1) CONSTRAINT PK_expense_categories PRIMARY KEY,
         name NVARCHAR(100) NOT NULL CONSTRAINT UQ_expense_categories_name UNIQUE,
         is_system BIT NOT NULL CONSTRAINT DF_ec_sys DEFAULT 0,
         is_archived BIT NOT NULL CONSTRAINT DF_ec_arch DEFAULT 0)`,
      `CREATE TABLE dbo.expenses (
         id INT IDENTITY(1,1) CONSTRAINT PK_expenses PRIMARY KEY,
         expense_no AS ('E-' + RIGHT('000000' + CAST(id AS VARCHAR(10)), 6)) PERSISTED,
         category_id INT NOT NULL CONSTRAINT FK_expenses_cat REFERENCES dbo.expense_categories(id),
         name NVARCHAR(150) NOT NULL,
         amount BIGINT NOT NULL CONSTRAINT CK_expenses_amount CHECK (amount <> 0),
         business_date DATE NOT NULL,
         created_at DATETIME2(0) NOT NULL CONSTRAINT DF_expenses_created DEFAULT SYSDATETIME(),
         reversal_of_id INT NULL CONSTRAINT FK_expenses_rev REFERENCES dbo.expenses(id),
         reversed_by_id INT NULL CONSTRAINT FK_expenses_revby REFERENCES dbo.expenses(id),
         reversal_reason NVARCHAR(500) NULL,
         notes NVARCHAR(1000) NULL)`,
      `CREATE INDEX IX_expenses_date ON dbo.expenses(business_date) INCLUDE (amount, category_id)`,
      `CREATE INDEX IX_expenses_cat ON dbo.expenses(category_id, business_date)`,
      `CREATE UNIQUE INDEX UX_expenses_reversal ON dbo.expenses(reversal_of_id) WHERE reversal_of_id IS NOT NULL`,

      // ---------------------------------------------------------------- audit
      `CREATE TABLE dbo.audit_log (
         id BIGINT IDENTITY(1,1) CONSTRAINT PK_audit_log PRIMARY KEY,
         at DATETIME2(0) NOT NULL CONSTRAINT DF_audit_at DEFAULT SYSDATETIME(),
         action VARCHAR(40) NOT NULL,
         entity VARCHAR(40) NOT NULL,
         entity_id INT NULL,
         details NVARCHAR(MAX) NULL)`,
      `CREATE INDEX IX_audit_entity ON dbo.audit_log(entity, entity_id)`,

      // ---------------------------------------------------------------- protection triggers
      ...ledgerLock('stock_movements', 'حركة المخزون'),
      ...ledgerLock('sale_lines', 'بند فاتورة البيع'),
      ...ledgerLock('purchase_lines', 'بند فاتورة الشراء'),
      ...ledgerLock('tailoring_entries', 'القيد المالي لطلب التفصيل'),
      ...ledgerLock('tailoring_payments', 'دفعة العميل'),
      ...ledgerLock('audit_log', 'سجل المراجعة'),
      ...documentLock('sales', 'فاتورة البيع', ['business_date', 'revenue', 'cost', 'profit', 'total_qty', 'reversal_of_id', 'customer_id']),
      ...documentLock('purchases', 'فاتورة الشراء', ['business_date', 'total', 'total_qty', 'reversal_of_id', 'supplier_id']),
      ...documentLock('expenses', 'المصروف', ['business_date', 'amount', 'category_id', 'reversal_of_id']),

      `CREATE TRIGGER dbo.trg_tailoring_orders_no_delete ON dbo.tailoring_orders INSTEAD OF DELETE AS
       BEGIN SET NOCOUNT ON; ${T('لا يمكن حذف طلب تفصيل. استخدم إلغاء الطلب.')} END`,
      `CREATE TRIGGER dbo.trg_tailoring_orders_guard ON dbo.tailoring_orders AFTER UPDATE AS
       BEGIN
         SET NOCOUNT ON;
         IF EXISTS (SELECT 1 FROM inserted i JOIN deleted d ON d.id = i.id
                    WHERE d.status IN ('COMPLETED','DELIVERED','CANCELLED')
                      AND (i.suit_price <> d.suit_price OR i.tailor_fee <> d.tailor_fee OR i.extra_costs <> d.extra_costs
                           OR i.fabric_source <> d.fabric_source
                           OR ISNULL(i.completed_date,'19000101') <> ISNULL(d.completed_date,'19000101')
                           OR (d.status = 'CANCELLED' AND i.status <> 'CANCELLED')
                           OR (d.status IN ('COMPLETED','DELIVERED') AND i.status NOT IN ('COMPLETED','DELIVERED'))))
           ${T('لا يمكن تعديل البيانات المالية لطلب مكتمل أو ملغي. استخدم قيد تسوية.')}
       END`,
      `CREATE TRIGGER dbo.trg_tfl_no_delete ON dbo.tailoring_fabric_lines INSTEAD OF DELETE AS
       BEGIN SET NOCOUNT ON; ${T('لا يمكن حذف بند قماش من طلب تفصيل.')} END`,
      `CREATE TRIGGER dbo.trg_tfl_guard ON dbo.tailoring_fabric_lines AFTER UPDATE AS
       BEGIN
         SET NOCOUNT ON;
         IF EXISTS (SELECT 1 FROM inserted i JOIN deleted d ON d.id = i.id
                    WHERE i.fabric_id <> d.fabric_id OR i.qty <> d.qty OR i.order_id <> d.order_id
                       OR (d.cost IS NOT NULL AND (i.cost IS NULL OR i.cost <> d.cost))
                       OR (d.state = 'RESERVED' AND i.state NOT IN ('RESERVED','CONSUMED','RELEASED'))
                       OR (d.state = 'CONSUMED' AND i.state NOT IN ('CONSUMED','RETURNED','WASTED'))
                       OR (d.state IN ('RETURNED','WASTED','RELEASED') AND i.state <> d.state))
           ${T('تعديل غير مسموح على بند القماش.')}
       END`,

      // ---------------------------------------------------------------- seed data
      `INSERT INTO dbo.expense_categories(name, is_system) VALUES
         (N'إيجار',1),(N'كهرباء',1),(N'مواصلات',1),(N'مرتبات',1),(N'صيانة',1),(N'مصروفات أخرى',1)`,
      `INSERT INTO dbo.settings(k, v) VALUES
         (N'shop_name', N'المصطفى للأقمشة والتفصيل'),
         (N'week_start', N'6'),
         (N'currency', N'EGP')`
    ]
  },
  {
    version: 2,
    name: 'allow deleting a fabric whose only history is its opening balance',
    batches: [
      // Movements stay undeletable, except the OPENING rows of the one fabric the app is deleting
      // (named in SESSION_CONTEXT) and only while that fabric has no other movement.
      `ALTER TRIGGER dbo.trg_stock_movements_no_delete ON dbo.stock_movements INSTEAD OF DELETE AS
       BEGIN
         SET NOCOUNT ON;
         DECLARE @fid INT = TRY_CAST(SESSION_CONTEXT(N'delete_fabric_id') AS INT);
         IF @fid IS NULL
            OR EXISTS (SELECT 1 FROM deleted WHERE fabric_id <> @fid OR kind <> 'OPENING')
            OR EXISTS (SELECT 1 FROM dbo.stock_movements WHERE fabric_id = @fid AND kind <> 'OPENING')
           ${T('لا يمكن حذف حركة المخزون. السجلات المالية محمية.')}
         DELETE m FROM dbo.stock_movements m JOIN deleted d ON d.id = m.id;
       END`
    ]
  },
  {
    version: 3,
    name: 'deleting a fabric also removes its released (never cut) tailoring lines',
    batches: [
      // A RELEASED line was only a reservation that was dropped (order edited or cancelled before cutting):
      // no stock moved and no cost. It may go with the fabric being deleted; every other line stays protected.
      `ALTER TRIGGER dbo.trg_tfl_no_delete ON dbo.tailoring_fabric_lines INSTEAD OF DELETE AS
       BEGIN
         SET NOCOUNT ON;
         DECLARE @fid INT = TRY_CAST(SESSION_CONTEXT(N'delete_fabric_id') AS INT);
         IF @fid IS NULL OR EXISTS (SELECT 1 FROM deleted WHERE fabric_id <> @fid OR state <> 'RELEASED')
           ${T('لا يمكن حذف بند قماش من طلب تفصيل.')}
         DELETE l FROM dbo.tailoring_fabric_lines l JOIN deleted d ON d.id = l.id;
       END`
    ]
  }
]

/** The tables of migrations 4 and 7 (kept fixed: those migrations ran with exactly this list). */
const BASE_REPLICATED_TABLES = [
  'settings',
  'fabric_types',
  'suppliers',
  'customers',
  'expense_categories',
  'fabrics',
  'purchases',
  'purchase_lines',
  'sales',
  'sale_lines',
  'tailoring_orders',
  'tailoring_fabric_lines',
  'tailoring_entries',
  'tailoring_payments',
  'expenses',
  'stock_movements',
  'audit_log'
] as const

/**
 * Business tables that exist in both copies of the database (the cloud and the shop computer).
 * Order matters: parents before children. The cloud upload copies them in this order.
 */
export const REPLICATED_TABLES = [
  ...BASE_REPLICATED_TABLES.slice(0, BASE_REPLICATED_TABLES.indexOf('tailoring_fabric_lines') + 1),
  'tailoring_order_items',
  ...BASE_REPLICATED_TABLES.slice(BASE_REPLICATED_TABLES.indexOf('tailoring_fabric_lines') + 1)
] as const

/** Tables keyed by a natural key, so they get a row version but no global unique id. */
const NATURAL_KEY_TABLES = new Set<string>(['settings'])

MIGRATIONS.push({
  version: 4,
  name: 'global unique ids, row versions and sync tables (cloud database)',
  batches: [
    // Every business row gets the same global id in the cloud and in the shop copy, and a row version
    // that changes on each update, so the sync can ask "what changed since version X?".
    ...BASE_REPLICATED_TABLES.flatMap((t) => [
      ...(NATURAL_KEY_TABLES.has(t)
        ? []
        : [
            `ALTER TABLE dbo.${t} ADD uid UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_${t}_uid DEFAULT NEWSEQUENTIALID()`,
            `CREATE UNIQUE INDEX UX_${t}_uid ON dbo.${t}(uid)`
          ]),
      `ALTER TABLE dbo.${t} ADD row_ver ROWVERSION`,
      `CREATE INDEX IX_${t}_row_ver ON dbo.${t}(row_ver)`
    ]),

    // ------------------------------------------------ shop computer: queue of operations waiting for the cloud
    `CREATE TABLE dbo.sync_op_queue (
       seq BIGINT IDENTITY(1,1) CONSTRAINT PK_sync_op_queue PRIMARY KEY,
       op_id UNIQUEIDENTIFIER NOT NULL CONSTRAINT UQ_sync_op_queue_op UNIQUE,
       kind VARCHAR(60) NOT NULL,
       payload NVARCHAR(MAX) NOT NULL,
       business_date DATE NOT NULL,
       recorded_at DATETIME2(3) NOT NULL CONSTRAINT DF_sync_op_queue_at DEFAULT SYSDATETIME(),
       state VARCHAR(10) NOT NULL CONSTRAINT DF_sync_op_queue_state DEFAULT 'PENDING'
         CONSTRAINT CK_sync_op_queue_state CHECK (state IN ('PENDING','SENT','CONFLICT')),
       attempts INT NOT NULL CONSTRAINT DF_sync_op_queue_attempts DEFAULT 0,
       last_error NVARCHAR(1000) NULL,
       sent_at DATETIME2(3) NULL)`,
    `CREATE INDEX IX_sync_op_queue_state ON dbo.sync_op_queue(state, seq)`,

    // ------------------------------------------------ cloud: operations already applied (never twice)
    `CREATE TABLE dbo.sync_applied_ops (
       op_id UNIQUEIDENTIFIER NOT NULL CONSTRAINT PK_sync_applied_ops PRIMARY KEY,
       device VARCHAR(40) NOT NULL,
       kind VARCHAR(60) NOT NULL,
       applied_at DATETIME2(3) NOT NULL CONSTRAINT DF_sync_applied_ops_at DEFAULT SYSDATETIME(),
       result NVARCHAR(MAX) NULL)`,

    // ------------------------------------------------ conflicts waiting for the owner's decision
    `CREATE TABLE dbo.sync_conflicts (
       id INT IDENTITY(1,1) CONSTRAINT PK_sync_conflicts PRIMARY KEY,
       op_id UNIQUEIDENTIFIER NOT NULL,
       device VARCHAR(40) NOT NULL,
       kind VARCHAR(60) NOT NULL,
       reason NVARCHAR(1000) NOT NULL,
       details NVARCHAR(MAX) NULL,
       options NVARCHAR(MAX) NULL,
       created_at DATETIME2(0) NOT NULL CONSTRAINT DF_sync_conflicts_at DEFAULT SYSDATETIME(),
       resolution NVARCHAR(200) NULL,
       resolved_by VARCHAR(40) NULL,
       resolved_at DATETIME2(0) NULL)`,
    `CREATE INDEX IX_sync_conflicts_open ON dbo.sync_conflicts(resolved_at, id)`,

    // ------------------------------------------------ shop computer: how far it has pulled from the cloud
    `CREATE TABLE dbo.sync_state (
       k VARCHAR(60) NOT NULL CONSTRAINT PK_sync_state PRIMARY KEY,
       v NVARCHAR(400) NULL,
       updated_at DATETIME2(0) NOT NULL CONSTRAINT DF_sync_state_at DEFAULT SYSDATETIME())`,

    // ------------------------------------------------ cloud: last contact and app version of each computer
    `CREATE TABLE dbo.sync_devices (
       device VARCHAR(40) NOT NULL CONSTRAINT PK_sync_devices PRIMARY KEY,
       role VARCHAR(10) NOT NULL CONSTRAINT CK_sync_devices_role CHECK (role IN ('SHOP','HOME')),
       app_version VARCHAR(20) NULL,
       schema_version INT NULL,
       last_seen_at DATETIME2(0) NULL,
       last_upload_at DATETIME2(0) NULL)`
  ]
})

MIGRATIONS.push({
  version: 5,
  name: 'operation queue: ids created by each operation, recording computer and app version',
  batches: [
    // The ids and global uids each shop operation created, so the cloud can create the very same rows.
    `ALTER TABLE dbo.sync_op_queue ADD allocations NVARCHAR(MAX) NULL, device VARCHAR(40) NULL, app_version VARCHAR(20) NULL`,
    // A conflict points to its operation; a resolved one keeps its history.
    `CREATE INDEX IX_sync_conflicts_op ON dbo.sync_conflicts(op_id)`
  ]
})

/**
 * Ids from this number up are made in the cloud (home computer, later the website); the shop computer's
 * own ids stay below it. So the shop and the cloud can both create rows, even offline, and an id never
 * means two different rows. Documents made in the cloud are numbered with an extra "H": SH-000001.
 */
export const CLOUD_ID_BASE = 1_000_000_000

const docNo = (col: string, letter: string) =>
  `${col} AS (CASE WHEN id >= ${CLOUD_ID_BASE}
     THEN '${letter}H-' + RIGHT('000000' + CAST(id - ${CLOUD_ID_BASE} + 1 AS VARCHAR(10)), 6)
     ELSE '${letter}-' + RIGHT('000000' + CAST(id AS VARCHAR(10)), 6) END) PERSISTED`

MIGRATIONS.push({
  version: 6,
  name: 'document numbers per computer: shop S-000001, cloud SH-000001',
  batches: [
    ['purchases', 'purchase_no', 'P'],
    ['sales', 'invoice_no', 'S'],
    ['tailoring_orders', 'order_no', 'T'],
    ['expenses', 'expense_no', 'E']
  ].flatMap(([table, col, letter]) => [`ALTER TABLE dbo.${table} DROP COLUMN ${col}`, `ALTER TABLE dbo.${table} ADD ${docNo(col, letter)}`])
})

MIGRATIONS.push({
  version: 7,
  name: 'deleted rows list, so the shop learns about rows deleted in the cloud',
  batches: [
    `CREATE TABLE dbo.sync_deletes (
       seq BIGINT IDENTITY(1,1) CONSTRAINT PK_sync_deletes PRIMARY KEY,
       tbl VARCHAR(60) NOT NULL,
       row_id BIGINT NOT NULL,
       deleted_at DATETIME2(0) NOT NULL CONSTRAINT DF_sync_deletes_at DEFAULT SYSDATETIME(),
       row_ver ROWVERSION)`,
    `CREATE INDEX IX_sync_deletes_rv ON dbo.sync_deletes(row_ver)`,
    // a delete that really happens (not one refused by a protection trigger) leaves its id here
    ...BASE_REPLICATED_TABLES.filter((t) => t !== 'settings').map(
      (t) => `CREATE TRIGGER dbo.trg_${t}_tombstone ON dbo.${t} AFTER DELETE AS
              BEGIN SET NOCOUNT ON; INSERT INTO dbo.sync_deletes(tbl, row_id) SELECT '${t}', id FROM deleted; END`
    )
  ]
})

MIGRATIONS.push({
  version: 8,
  name: 'a shop sale that reaches the cloud after the fabric was sold elsewhere is recorded, even below zero',
  batches: [
    // The program itself still refuses to sell more than the balance. Only a shop sale arriving through the
    // sync may take a fabric below zero, and then it is listed for the owner to review (stocktake/reversal).
    `ALTER TABLE dbo.fabrics DROP CONSTRAINT CK_fabrics_stock`,
    `ALTER TABLE dbo.fabrics ADD CONSTRAINT CK_fabrics_stock CHECK (reserved_qty >= 0)`
  ]
})

MIGRATIONS.push({
  version: 9,
  name: 'a shop operation the owner chose to drop after a conflict',
  batches: [
    `ALTER TABLE dbo.sync_op_queue DROP CONSTRAINT CK_sync_op_queue_state`,
    `ALTER TABLE dbo.sync_op_queue ADD CONSTRAINT CK_sync_op_queue_state CHECK (state IN ('PENDING','SENT','CONFLICT','DROPPED'))`,
    `ALTER TABLE dbo.sync_op_queue ADD resolution NVARCHAR(200) NULL, resolved_at DATETIME2(0) NULL`
  ]
})

MIGRATIONS.push({
  version: 10,
  name: 'fabrics shown on the website, and what the website may read',
  batches: [
    `ALTER TABLE dbo.fabrics ADD show_on_website BIT NOT NULL CONSTRAINT DF_fabrics_web DEFAULT 0`,
    // The website reads fabrics only through this view: no costs, no stock value, no supplier. Available
    // meters never go below zero here (a shop sale can take the ledger below zero, plan §3.4).
    `CREATE VIEW dbo.v_website_fabrics AS
       SELECT f.id, f.sku, f.name, f.type_id, t.name AS type_name,
              f.default_sell_price AS sell_price,
              CAST(CASE WHEN f.stock_qty - f.reserved_qty > 0 THEN f.stock_qty - f.reserved_qty ELSE 0 END AS BIGINT) AS available_cm,
              f.show_on_website, f.is_archived, f.updated_at
         FROM dbo.fabrics f
         LEFT JOIN dbo.fabric_types t ON t.id = f.type_id`
  ]
})

MIGRATIONS.push({
  version: 11,
  name: 'customers app: measurements on the customer, items of a tailoring order, inbox and read views',
  batches: [
    // ------------------------------------------------ the customer's measurements and tailors (as in the customers app)
    `ALTER TABLE dbo.customers ADD
       app_id BIGINT NULL,
       measurements NVARCHAR(MAX) NULL,
       jacket_notes NVARCHAR(1000) NULL,
       trouser_notes NVARCHAR(1000) NULL,
       jacket_tailor NVARCHAR(150) NULL,
       trouser_tailor NVARCHAR(150) NULL,
       shirt_tailor NVARCHAR(150) NULL`,
    // the customer's number in the customers app (unique on every device), to find the same customer again
    `CREATE UNIQUE INDEX UX_customers_app_id ON dbo.customers(app_id) WHERE app_id IS NOT NULL`,

    // ------------------------------------------------ an order or a payment sent from the customers app is recorded once
    `ALTER TABLE dbo.tailoring_orders ADD app_msg_id UNIQUEIDENTIFIER NULL`,
    `CREATE UNIQUE INDEX UX_to_app_msg ON dbo.tailoring_orders(app_msg_id) WHERE app_msg_id IS NOT NULL`,
    `ALTER TABLE dbo.tailoring_payments ADD app_msg_id UNIQUEIDENTIFIER NULL`,
    `CREATE UNIQUE INDEX UX_tp_app_msg ON dbo.tailoring_payments(app_msg_id) WHERE app_msg_id IS NOT NULL`,

    // ------------------------------------------------ the items of one order (two suits with different fabrics...)
    // The order's price and tailor fee are the sums of its items. Fabric from the shop is reserved through
    // tailoring_fabric_lines as before; the item keeps which line is its own.
    `CREATE TABLE dbo.tailoring_order_items (
       id INT IDENTITY(1,1) CONSTRAINT PK_tailoring_order_items PRIMARY KEY,
       order_id INT NOT NULL CONSTRAINT FK_toi_order REFERENCES dbo.tailoring_orders(id),
       sort INT NOT NULL CONSTRAINT DF_toi_sort DEFAULT 0,
       item_type NVARCHAR(60) NOT NULL,
       fabric_source VARCHAR(10) NOT NULL CONSTRAINT CK_toi_source CHECK (fabric_source IN ('STORE','CUSTOMER')),
       fabric_id INT NULL,
       fabric_line_id INT NULL,
       fabric_name NVARCHAR(150) NULL,
       qty BIGINT NULL CONSTRAINT CK_toi_qty CHECK (qty IS NULL OR qty > 0),
       price BIGINT NOT NULL CONSTRAINT CK_toi_price CHECK (price >= 0),
       tailor_fee BIGINT NOT NULL CONSTRAINT CK_toi_fee CHECK (tailor_fee >= 0),
       notes NVARCHAR(500) NULL,
       uid UNIQUEIDENTIFIER NOT NULL CONSTRAINT DF_tailoring_order_items_uid DEFAULT NEWSEQUENTIALID(),
       row_ver ROWVERSION)`,
    `CREATE INDEX IX_toi_order ON dbo.tailoring_order_items(order_id)`,
    `CREATE UNIQUE INDEX UX_tailoring_order_items_uid ON dbo.tailoring_order_items(uid)`,
    `CREATE INDEX IX_tailoring_order_items_row_ver ON dbo.tailoring_order_items(row_ver)`,
    `CREATE TRIGGER dbo.trg_tailoring_order_items_tombstone ON dbo.tailoring_order_items AFTER DELETE AS
     BEGIN SET NOCOUNT ON; INSERT INTO dbo.sync_deletes(tbl, row_id) SELECT 'tailoring_order_items', id FROM deleted; END`,

    // ------------------------------------------------ cloud: what the customers app sends, waiting for the shop computer
    // The app writes only here. The shop computer's background sync records each message with the system's
    // own code (same reservation, same queue), then writes the result back on the message.
    `CREATE TABLE dbo.app_inbox (
       id BIGINT IDENTITY(1,1) CONSTRAINT PK_app_inbox PRIMARY KEY,
       msg_id UNIQUEIDENTIFIER NOT NULL CONSTRAINT UQ_app_inbox_msg UNIQUE,
       device NVARCHAR(60) NULL,
       kind VARCHAR(40) NOT NULL,
       payload NVARCHAR(MAX) NOT NULL,
       received_at DATETIME2(0) NOT NULL CONSTRAINT DF_app_inbox_at DEFAULT SYSDATETIME(),
       state VARCHAR(10) NOT NULL CONSTRAINT DF_app_inbox_state DEFAULT 'NEW'
         CONSTRAINT CK_app_inbox_state CHECK (state IN ('NEW','DONE','REJECTED')),
       result NVARCHAR(MAX) NULL,
       error NVARCHAR(1000) NULL,
       done_at DATETIME2(0) NULL)`,
    `CREATE INDEX IX_app_inbox_state ON dbo.app_inbox(state, id)`,

    // ------------------------------------------------ what the customers app reads (no costs)
    `CREATE VIEW dbo.v_app_fabrics AS
       SELECT f.id, f.sku, f.name, t.name AS type_name, f.default_sell_price AS sell_price,
              CAST(CASE WHEN f.stock_qty - f.reserved_qty > 0 THEN f.stock_qty - f.reserved_qty ELSE 0 END AS BIGINT) AS available_cm,
              f.is_archived, f.updated_at
         FROM dbo.fabrics f
         LEFT JOIN dbo.fabric_types t ON t.id = f.type_id`,
    `CREATE VIEW dbo.v_app_orders AS
       SELECT o.id, o.order_no, o.app_msg_id, o.customer_id, o.status, o.suit_price,
              ISNULL(p.paid, 0) AS paid,
              CASE WHEN o.status = 'CANCELLED' THEN 0
                   WHEN o.status IN ('COMPLETED','DELIVERED') THEN ISNULL(e.revenue, 0)
                   ELSE o.suit_price END - ISNULL(p.paid, 0) AS remaining,
              o.updated_at
         FROM dbo.tailoring_orders o
         OUTER APPLY (SELECT SUM(amount) AS paid FROM dbo.tailoring_payments WHERE order_id = o.id) p
         OUTER APPLY (SELECT SUM(revenue) AS revenue FROM dbo.tailoring_entries WHERE order_id = o.id) e`
  ]
})

MIGRATIONS.push({
  version: 12,
  name: 'app_fabric_sales',
  batches: [
    // a fabric sale sent from the customers/mobile app is recorded once
    `ALTER TABLE dbo.sales ADD app_msg_id UNIQUEIDENTIFIER NULL`,
    `CREATE UNIQUE INDEX UX_sales_app_msg ON dbo.sales(app_msg_id) WHERE app_msg_id IS NOT NULL`,

    // include stock quantity, value, and weighted-average cost in v_app_fabrics so the app can show live cost & profit
    `ALTER VIEW dbo.v_app_fabrics AS
       SELECT f.id, f.sku, f.name, t.name AS type_name, f.default_sell_price AS sell_price,
              CAST(CASE WHEN f.stock_qty - f.reserved_qty > 0 THEN f.stock_qty - f.reserved_qty ELSE 0 END AS BIGINT) AS available_cm,
              f.is_archived, f.updated_at,
              f.stock_qty AS stock_cm,
              f.stock_value,
              CASE WHEN f.stock_qty > 0 THEN CAST(ROUND(f.stock_value * 100.0 / f.stock_qty, 0) AS BIGINT) ELSE f.last_purchase_cost END AS avg_cost
         FROM dbo.fabrics f
         LEFT JOIN dbo.fabric_types t ON t.id = f.type_id`,

    // fabric sales list + lines (plus store fabric used in tailoring orders, tagged as TAILORING) for the customers/mobile app
    `CREATE VIEW dbo.v_app_sales AS
       SELECT s.id, s.invoice_no, s.customer_id,
              COALESCE(s.customer_name, c.name) AS customer_name,
              COALESCE(s.customer_phone, c.phone) AS customer_phone,
              CONVERT(CHAR(10), s.business_date, 23) AS business_date,
              CONVERT(VARCHAR(19), s.created_at, 120) AS created_at,
              s.total_qty, s.revenue, s.cost, s.profit,
              s.reversal_of_id, ro.invoice_no AS reversal_of_no,
              s.reversed_by_id, rb.invoice_no AS reversed_by_no,
              s.reversal_reason, s.notes,
              CONVERT(VARCHAR(36), s.app_msg_id) AS app_msg_id,
              'SALE' AS source,
              STUFF((SELECT N'، ' + f.name FROM dbo.sale_lines l JOIN dbo.fabrics f ON f.id = l.fabric_id
                      WHERE l.sale_id = s.id FOR XML PATH(''), TYPE).value('.', 'NVARCHAR(MAX)'), 1, 2, '') AS fabric_names,
              (SELECT l.id, l.fabric_id, f.name AS fabric_name, f.sku, t.name AS type_name,
                      l.qty, l.unit_price, l.unit_cost, l.revenue, l.cost, l.profit
                 FROM dbo.sale_lines l
                 JOIN dbo.fabrics f ON f.id = l.fabric_id
                 LEFT JOIN dbo.fabric_types t ON t.id = f.type_id
                WHERE l.sale_id = s.id
                ORDER BY l.id
                FOR JSON PATH) AS lines_json
         FROM dbo.sales s
         LEFT JOIN dbo.customers c ON c.id = s.customer_id
         LEFT JOIN dbo.sales ro ON ro.id = s.reversal_of_id
         LEFT JOIN dbo.sales rb ON rb.id = s.reversed_by_id
       UNION ALL
       SELECT -o.id AS id, o.order_no AS invoice_no, o.customer_id,
              COALESCE(o.customer_name, c.name) AS customer_name,
              COALESCE(o.customer_phone, c.phone) AS customer_phone,
              CONVERT(CHAR(10), o.order_date, 23) AS business_date,
              CONVERT(VARCHAR(19), o.created_at, 120) AS created_at,
              ISNULL(agg.total_qty, 0) AS total_qty,
              ISNULL(agg.revenue, 0) AS revenue,
              ISNULL(agg.cost, 0) AS cost,
              ISNULL(agg.revenue, 0) - ISNULL(agg.cost, 0) AS profit,
              CAST(NULL AS INT) AS reversal_of_id, CAST(NULL AS NVARCHAR(30)) AS reversal_of_no,
              CAST(NULL AS INT) AS reversed_by_id, CAST(NULL AS NVARCHAR(30)) AS reversed_by_no,
              CAST(NULL AS NVARCHAR(500)) AS reversal_reason, o.notes,
              CONVERT(VARCHAR(36), o.app_msg_id) AS app_msg_id,
              'TAILORING' AS source,
              STUFF((SELECT N'، ' + f.name FROM dbo.tailoring_fabric_lines l JOIN dbo.fabrics f ON f.id = l.fabric_id
                      WHERE l.order_id = o.id AND l.state IN ('RESERVED', 'CONSUMED') FOR XML PATH(''), TYPE).value('.', 'NVARCHAR(MAX)'), 1, 2, '') AS fabric_names,
              (SELECT l.id, l.fabric_id, f.name AS fabric_name, f.sku, t.name AS type_name, l.qty,
                      ISNULL(f.default_sell_price, 0) AS unit_price,
                      CASE WHEN l.qty > 0 THEN CAST(ROUND(ISNULL(l.cost, CASE WHEN f.stock_qty > 0 THEN CAST(ROUND(f.stock_value * 1.0 * l.qty / f.stock_qty, 0) AS BIGINT) ELSE CAST(ROUND(l.qty * f.last_purchase_cost / 100.0, 0) AS BIGINT) END) * 100.0 / l.qty, 0) AS BIGINT) ELSE 0 END AS unit_cost,
                      CAST(ROUND(l.qty * ISNULL(f.default_sell_price, 0) / 100.0, 0) AS BIGINT) AS revenue,
                      ISNULL(l.cost, CASE WHEN f.stock_qty > 0 THEN CAST(ROUND(f.stock_value * 1.0 * l.qty / f.stock_qty, 0) AS BIGINT) ELSE CAST(ROUND(l.qty * f.last_purchase_cost / 100.0, 0) AS BIGINT) END) AS cost,
                      CAST(ROUND(l.qty * ISNULL(f.default_sell_price, 0) / 100.0, 0) AS BIGINT) - ISNULL(l.cost, CASE WHEN f.stock_qty > 0 THEN CAST(ROUND(f.stock_value * 1.0 * l.qty / f.stock_qty, 0) AS BIGINT) ELSE CAST(ROUND(l.qty * f.last_purchase_cost / 100.0, 0) AS BIGINT) END) AS profit
                 FROM dbo.tailoring_fabric_lines l
                 JOIN dbo.fabrics f ON f.id = l.fabric_id
                 LEFT JOIN dbo.fabric_types t ON t.id = f.type_id
                WHERE l.order_id = o.id AND l.state IN ('RESERVED', 'CONSUMED')
                ORDER BY l.id
                FOR JSON PATH) AS lines_json
         FROM dbo.tailoring_orders o
         LEFT JOIN dbo.customers c ON c.id = o.customer_id
         OUTER APPLY (
           SELECT SUM(l.qty) AS total_qty,
                  SUM(CAST(ROUND(l.qty * ISNULL(f.default_sell_price, 0) / 100.0, 0) AS BIGINT)) AS revenue,
                  SUM(ISNULL(l.cost, CASE WHEN f.stock_qty > 0 THEN CAST(ROUND(f.stock_value * 1.0 * l.qty / f.stock_qty, 0) AS BIGINT) ELSE CAST(ROUND(l.qty * f.last_purchase_cost / 100.0, 0) AS BIGINT) END)) AS cost
             FROM dbo.tailoring_fabric_lines l
             JOIN dbo.fabrics f ON f.id = l.fabric_id
            WHERE l.order_id = o.id AND l.state IN ('RESERVED', 'CONSUMED')
         ) agg
        WHERE o.status <> 'CANCELLED'
          AND EXISTS (SELECT 1 FROM dbo.tailoring_fabric_lines l WHERE l.order_id = o.id AND l.state IN ('RESERVED', 'CONSUMED'))`
  ]
})

MIGRATIONS.push({
  version: 13,
  name: 'app_sales_tailoring_at_cost',
  batches: [
    `ALTER VIEW dbo.v_app_sales AS
       SELECT s.id, s.invoice_no, s.customer_id,
              COALESCE(s.customer_name, c.name) AS customer_name,
              COALESCE(s.customer_phone, c.phone) AS customer_phone,
              CONVERT(CHAR(10), s.business_date, 23) AS business_date,
              CONVERT(VARCHAR(19), s.created_at, 120) AS created_at,
              s.total_qty, s.revenue, s.cost, s.profit,
              s.reversal_of_id, ro.invoice_no AS reversal_of_no,
              s.reversed_by_id, rb.invoice_no AS reversed_by_no,
              s.reversal_reason, s.notes,
              CONVERT(VARCHAR(36), s.app_msg_id) AS app_msg_id,
              'SALE' AS source,
              STUFF((SELECT N'، ' + f.name FROM dbo.sale_lines l JOIN dbo.fabrics f ON f.id = l.fabric_id
                      WHERE l.sale_id = s.id FOR XML PATH(''), TYPE).value('.', 'NVARCHAR(MAX)'), 1, 2, '') AS fabric_names,
              (SELECT l.id, l.fabric_id, f.name AS fabric_name, f.sku, t.name AS type_name,
                      l.qty, l.unit_price, l.unit_cost, l.revenue, l.cost, l.profit
                 FROM dbo.sale_lines l
                 JOIN dbo.fabrics f ON f.id = l.fabric_id
                 LEFT JOIN dbo.fabric_types t ON t.id = f.type_id
                WHERE l.sale_id = s.id
                ORDER BY l.id
                FOR JSON PATH) AS lines_json
         FROM dbo.sales s
         LEFT JOIN dbo.customers c ON c.id = s.customer_id
         LEFT JOIN dbo.sales ro ON ro.id = s.reversal_of_id
         LEFT JOIN dbo.sales rb ON rb.id = s.reversed_by_id
       UNION ALL
       SELECT -o.id AS id, o.order_no AS invoice_no, o.customer_id,
              COALESCE(o.customer_name, c.name) AS customer_name,
              COALESCE(o.customer_phone, c.phone) AS customer_phone,
              CONVERT(CHAR(10), o.order_date, 23) AS business_date,
              CONVERT(VARCHAR(19), o.created_at, 120) AS created_at,
              ISNULL(agg.total_qty, 0) AS total_qty,
              ISNULL(agg.cost, 0) AS revenue,
              ISNULL(agg.cost, 0) AS cost,
              CAST(0 AS BIGINT) AS profit,
              CAST(NULL AS INT) AS reversal_of_id, CAST(NULL AS NVARCHAR(30)) AS reversal_of_no,
              CAST(NULL AS INT) AS reversed_by_id, CAST(NULL AS NVARCHAR(30)) AS reversed_by_no,
              CAST(NULL AS NVARCHAR(500)) AS reversal_reason, o.notes,
              CONVERT(VARCHAR(36), o.app_msg_id) AS app_msg_id,
              'TAILORING' AS source,
              STUFF((SELECT N'، ' + f.name FROM dbo.tailoring_fabric_lines l JOIN dbo.fabrics f ON f.id = l.fabric_id
                      WHERE l.order_id = o.id AND l.state IN ('RESERVED', 'CONSUMED') FOR XML PATH(''), TYPE).value('.', 'NVARCHAR(MAX)'), 1, 2, '') AS fabric_names,
              (SELECT l.id, l.fabric_id, f.name AS fabric_name, f.sku, t.name AS type_name, l.qty,
                      CASE WHEN l.qty > 0 THEN CAST(ROUND(ISNULL(l.cost, CASE WHEN f.stock_qty > 0 THEN CAST(ROUND(f.stock_value * 1.0 * l.qty / f.stock_qty, 0) AS BIGINT) ELSE CAST(ROUND(l.qty * f.last_purchase_cost / 100.0, 0) AS BIGINT) END) * 100.0 / l.qty, 0) AS BIGINT) ELSE 0 END AS unit_price,
                      CASE WHEN l.qty > 0 THEN CAST(ROUND(ISNULL(l.cost, CASE WHEN f.stock_qty > 0 THEN CAST(ROUND(f.stock_value * 1.0 * l.qty / f.stock_qty, 0) AS BIGINT) ELSE CAST(ROUND(l.qty * f.last_purchase_cost / 100.0, 0) AS BIGINT) END) * 100.0 / l.qty, 0) AS BIGINT) ELSE 0 END AS unit_cost,
                      ISNULL(l.cost, CASE WHEN f.stock_qty > 0 THEN CAST(ROUND(f.stock_value * 1.0 * l.qty / f.stock_qty, 0) AS BIGINT) ELSE CAST(ROUND(l.qty * f.last_purchase_cost / 100.0, 0) AS BIGINT) END) AS revenue,
                      ISNULL(l.cost, CASE WHEN f.stock_qty > 0 THEN CAST(ROUND(f.stock_value * 1.0 * l.qty / f.stock_qty, 0) AS BIGINT) ELSE CAST(ROUND(l.qty * f.last_purchase_cost / 100.0, 0) AS BIGINT) END) AS cost,
                      CAST(0 AS BIGINT) AS profit
                 FROM dbo.tailoring_fabric_lines l
                 JOIN dbo.fabrics f ON f.id = l.fabric_id
                 LEFT JOIN dbo.fabric_types t ON t.id = f.type_id
                WHERE l.order_id = o.id AND l.state IN ('RESERVED', 'CONSUMED')
                ORDER BY l.id
                FOR JSON PATH) AS lines_json
         FROM dbo.tailoring_orders o
         LEFT JOIN dbo.customers c ON c.id = o.customer_id
         OUTER APPLY (
           SELECT SUM(l.qty) AS total_qty,
                  SUM(ISNULL(l.cost, CASE WHEN f.stock_qty > 0 THEN CAST(ROUND(f.stock_value * 1.0 * l.qty / f.stock_qty, 0) AS BIGINT) ELSE CAST(ROUND(l.qty * f.last_purchase_cost / 100.0, 0) AS BIGINT) END)) AS cost
             FROM dbo.tailoring_fabric_lines l
             JOIN dbo.fabrics f ON f.id = l.fabric_id
            WHERE l.order_id = o.id AND l.state IN ('RESERVED', 'CONSUMED')
         ) agg
        WHERE o.status <> 'CANCELLED'
          AND EXISTS (SELECT 1 FROM dbo.tailoring_fabric_lines l WHERE l.order_id = o.id AND l.state IN ('RESERVED', 'CONSUMED'))`,

    // expenses sent from the customers/mobile app are recorded once
    `ALTER TABLE dbo.expenses ADD app_msg_id UNIQUEIDENTIFIER NULL`,
    `CREATE UNIQUE INDEX UX_expenses_app_msg ON dbo.expenses(app_msg_id) WHERE app_msg_id IS NOT NULL`,

    // expense categories and expenses list for the customers/mobile app
    `CREATE VIEW dbo.v_app_expense_categories AS
       SELECT id, name, is_system
         FROM dbo.expense_categories
        WHERE is_archived = 0`,

    `CREATE VIEW dbo.v_app_expenses AS
       SELECT e.id, e.expense_no, e.category_id, c.name AS category_name, e.name, e.amount,
              CONVERT(CHAR(10), e.business_date, 23) AS business_date,
              CONVERT(VARCHAR(19), e.created_at, 120) AS created_at,
              e.reversal_of_id, e.reversed_by_id, e.reversal_reason, e.notes,
              CONVERT(VARCHAR(36), e.app_msg_id) AS app_msg_id
         FROM dbo.expenses e
         JOIN dbo.expense_categories c ON c.id = e.category_id`
  ]
})

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version

export async function migrate(db: Database): Promise<{ applied: number[] }> {
  await db.exec(`IF OBJECT_ID('dbo.schema_migrations') IS NULL
    CREATE TABLE dbo.schema_migrations (
      version INT NOT NULL CONSTRAINT PK_schema_migrations PRIMARY KEY,
      name NVARCHAR(200) NOT NULL,
      applied_at DATETIME2(0) NOT NULL CONSTRAINT DF_sm_applied DEFAULT SYSDATETIME())`)
  const done = new Set((await db.query<{ version: number }>('SELECT version FROM dbo.schema_migrations')).map((r) => r.version))
  const applied: number[] = []
  for (const m of MIGRATIONS) {
    if (done.has(m.version)) continue
    await db.tx(async (q) => {
      for (const batch of m.batches) await q.exec(batch)
      await q.exec('INSERT INTO dbo.schema_migrations(version, name) VALUES (@v, @n)', { v: m.version, n: m.name })
    })
    applied.push(m.version)
  }
  return { applied }
}
