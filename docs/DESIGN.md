# Almostafa System — Architecture & Accounting Design (Proposal, v0.1)

Status: **approved 2026-11-29** with all default decisions D1–D6; database changed to SQL Server.

## 1. Current state

`C:\almostafa-system` is empty (no code, not a git repo). Toolchains on this laptop:
Node 26 / npm 11, .NET 10 SDK, Python 3.14, Git. No Rust (rules out Tauri without extra installs).

## 2. Technology stack (proposed)

| Layer | Choice | Why |
|---|---|---|
| Desktop shell | **Electron** + electron-builder (Windows NSIS installer) | Mature, offline, Chromium renders Arabic/RTL perfectly, prints PDF natively |
| UI | **React + TypeScript + Vite**, Tailwind CSS (RTL via `dir="rtl"`), TanStack Table (virtualized), ECharts | Fast data entry, large tables, interactive charts |
| Font | Bundled *Cairo* / *IBM Plex Sans Arabic* (offline) | Clear Arabic labels |
| Database | **Microsoft SQL Server 2025 Express** (local instance `.\SQL2025`), database **`AlmostafaStore`**, accessed with `mssql` + `msnodesqlv8` (ODBC Driver 18, shared memory, Windows authentication) | Requested by owner. ACID transactions, constraints + triggers, native `BACKUP`/`RESTORE`. No TCP or server reconfiguration needed. The pre-existing `almostafa` database (another EF Core app) is **not touched**. |
| Money math | Integers in **piasters (قرش = 1/100 EGP)**; quantities in **centimeters**; `decimal.js` for intermediate rates with explicit half-up rounding | No floating-point drift |
| Excel export | `exceljs` (RTL sheets) | |
| PDF export | Electron `printToPDF` of an RTL HTML report | Correct Arabic shaping (most JS PDF libs break Arabic) |
| Tests | Vitest (accounting core against a throwaway `AlmostafaStore_Test` database) + Playwright for Electron (restart / backup / restore E2E) | |

### Layering (clean architecture)

```
renderer (React UI)         – forms, tables, charts; NO financial math
   │  typed IPC via contextBridge (preload)
main process
   ├─ ipc/        thin handlers, input validation (zod)
   ├─ services/   InventoryService, PurchaseService, SalesService,
   │              TailoringService, ExpenseService, ReportService, BackupService
   ├─ accounting/ money.ts, qty.ts, costing.ts (WAC pool), formulas.ts  ← single source of truth
   └─ db/         connection, migrations, repositories, integrity triggers
```

All multi-row operations (sale + lines + stock movements + cached balances) run inside **one
`db.transaction()`** — they all commit or all roll back.

## 3. Database schema

All money columns are INTEGER piasters, all quantities INTEGER centimeters. Every financial row
has `created_at` (timestamp) and `business_date` (`YYYY-MM-DD`, indexed) used by reports.

**Master data**
- `fabric_types(id, name UNIQUE)`
- `suppliers(id, name, phone, notes)`
- `customers(id, name, phone, notes)` — optional on every transaction
- `fabrics(id, sku UNIQUE, name, type_id→fabric_types, supplier_id→suppliers, default_sell_price,
  initial_qty, stock_qty, stock_value, is_archived, notes, created_at, updated_at)`
  - `stock_qty` / `stock_value` are **cached balances** of the stock ledger (see below).
  - Average cost per meter = `stock_value / stock_qty` (derived, never typed in after opening).
- `expense_categories(id, name, is_system)` — seeded: إيجار، كهرباء، مواصلات، مرتبات، صيانة، أخرى

**Inventory ledger (source of truth for stock)**
- `stock_movements(id, fabric_id, business_date, created_at, kind, qty_delta, value_delta,
  unit_cost, ref_type, ref_id, qty_after, value_after)`
  - `kind` ∈ OPENING, PURCHASE, SALE, SALE_REVERSAL, TAILORING_CONSUME, TAILORING_RETURN,
    ADJUSTMENT, WASTE, PURCHASE_REVERSAL
  - Invariant: `fabrics.stock_qty = Σ qty_delta`, `fabrics.stock_value = Σ value_delta` (checked by a
    "data health" routine and by tests).

**Purchases (stock in — NOT an expense)**
- `purchases(id, purchase_no, supplier_id, business_date, status, reversal_of_id, notes, total)`
- `purchase_lines(id, purchase_id, fabric_id, qty, unit_cost, line_total)`

**Fabric sales**
- `sales(id, invoice_no UNIQUE, customer_id, business_date, created_at, status POSTED|REVERSED,
  reversal_of_id, revenue, cost, profit, notes)`
- `sale_lines(id, sale_id, fabric_id, qty, unit_price, revenue, unit_cost_snapshot, cost, profit)`
  - An invoice can hold several fabrics (one-line sale is the common case).

**Tailoring**
- `tailoring_orders(id, order_no UNIQUE, customer_id, suit_price, tailor_fee, extra_costs,
  fabric_cost, net_profit, status, order_date, due_date, recognized_date, cancelled_at, notes)`
- `tailoring_fabric_lines(id, order_id, fabric_id, qty, unit_cost_snapshot, cost)` — suit fabric,
  lining, etc.
- `tailoring_payments(id, order_id, business_date, amount, kind DEPOSIT|BALANCE|REFUND)` — *optional,
  see decision D4*

**Expenses**
- `expenses(id, category_id, name, amount, business_date, created_at, status, reversal_of_id, notes)`

**System**
- `audit_log(id, at, action, entity, entity_id, before_json, after_json)`
- `settings(key, value)` — shop name, week start (default **Saturday**), backup folder, retention
- `schema_migrations(version, applied_at)`

**Indexes**: `business_date` on sales, sale_lines (via sale), tailoring_orders(recognized_date),
expenses, purchases, stock_movements; `(fabric_id, business_date)` on stock_movements and
sale_lines; unique on sku / invoice_no / order_no; `status` where filtered.

**Integrity triggers** (DB-level, not just UI): `BEFORE DELETE` on posted sales / lines / expenses /
movements / delivered orders → `RAISE(ABORT)`; `BEFORE UPDATE` on posted rows allows only legal
status transitions. A fabric with any movement other than OPENING can only be **archived**, not deleted.

## 4. Accounting logic

### 4.1 Inventory costing — Weighted Average Cost (WAC) value pool
Each fabric keeps a quantity pool and a value pool.
- **Purchase** of q at cost c: `qty += q`, `value += q × c`.
- **Issue** (sale or tailoring) of q: `cost = round(value × q / qty)`; if q empties the stock,
  `cost = value` exactly (no leftover piasters). `qty -= q`, `value -= cost`.
- The resulting cost is **snapshotted** on the sale line / tailoring line. Later price changes never
  touch it. Editing a fabric's default selling price changes nothing historical.

### 4.2 Formulas (one module, used by every screen and report)
- Sale line: `revenue = qty × unit_price`, `cost = WAC issue cost`, `gross_profit = revenue − cost`
- Tailoring order: `fabric_cost = Σ line costs (WAC)`, `tailoring_cost = tailor_fee + extra_costs`,
  `net_profit = suit_price − fabric_cost − tailoring_cost`
- Period (any date range):
  - `Total revenue = fabric sales revenue + tailoring revenue (recognized orders)`
  - `Fabric gross profit = Σ sale revenue − Σ sale cost`
  - `Tailoring profit = Σ net_profit of orders recognized in range`
  - `Expenses = Σ expenses in range`
  - **`Net profit = fabric gross profit + tailoring profit − expenses`** (+ inventory count adjustments gain/loss, normally 0, shown as its own line)
- Inventory value = `Σ fabrics.stock_value`; total stock = `Σ stock_qty`.

### 4.3 How the modules interact

```
Purchase ──► stock_movements(+qty,+value) ──► fabrics balances
Sale ──────► sale_lines (price + WAC cost snapshot) ──► stock_movements(−qty,−value)
Tailoring ─► tailoring_fabric_lines (WAC snapshot) ──► stock_movements(TAILORING_CONSUME)
            order profit recognized on recognized_date
Expense ───► expenses (operating costs only)
Reports ───► SQL aggregates over the above by business_date  (nothing stored, always reproducible)
```

### 4.4 Double-counting traps and how they are prevented
| Trap | Rule |
|---|---|
| Fabric purchases counted as an expense *and* as cost of sold fabric | Purchases go to inventory only. Cost hits profit **only when fabric leaves stock** (sale/tailoring). The Expenses module has no "fabric purchase" category. |
| Fabric used in tailoring counted as a fabric sale *and* as tailoring cost | Internal consumption is a stock movement at cost, **no revenue, no sales profit**. Its cost appears once — inside the order's `fabric_cost`. |
| Tailor fee entered on the order *and* again as an expense | Per-order tailor fees live only on the order. If a tailor is on a monthly salary, record the salary in Expenses and set tailor fee = 0 on orders (settings note + UI hint). |
| Tailoring revenue counted at order time *and* at delivery | Revenue/profit recognized **once**, on `recognized_date` (decision D2). Deposits are cash, not revenue. |
| Reports using current prices | Reports read snapshot columns only (`unit_cost_snapshot`, `cost`, `revenue`), never `fabrics` prices. |
| Editing history | Posted rows are immutable (triggers). Corrections = **reversal record** dated the day of correction (negative mirror + stock returned at the original cost), then a new correct record. Historical days stay exactly as reported. |

### 4.5 Edge cases
- Insufficient stock → sale/consumption rejected (transaction rolled back); no negative stock.
- Zero / negative quantity or price → rejected by validation (zod) **and** DB `CHECK` constraints.
- Selling below cost → allowed with a warning (it's a real-world discount).
- Cancelled tailoring order: before fabric cut → no stock effect; after cut → choose *return to
  stock* (TAILORING_RETURN at original cost) or *write-off as waste* (loss shown in reports).
- Reversing a sale whose fabric was since restocked at another price → returned at the original
  snapshot cost (WAC pool updated correctly).

## 5. Reliability & backups (SQL Server)
- The app creates `AlmostafaStore` on first run and applies versioned migrations (`schema_migrations`).
  `READ_COMMITTED_SNAPSHOT ON`; stock rows are locked with `UPDLOCK` inside every stock transaction.
- Money = `BIGINT` piasters, quantity = `BIGINT` centimeters. Document numbers are persisted
  computed columns (`S-000001`, `T-000001`, `P-000001`, `E-000001`).
- Immutability enforced by T-SQL triggers (`INSTEAD OF DELETE` / guarded `UPDATE` → `THROW`) and
  `CHECK` constraints; a filtered unique index makes it impossible to recognize a tailoring order twice
  or to reverse a document twice.
- Express has no SQL Agent, so the **app** schedules backups: `BACKUP DATABASE … WITH CHECKSUM` into
  `C:\ProgramData\AlmostafaSystem\Backups` (folder ACL grants the SQL service account write access):
  on start (if last > 12 h), every 4 h when data changed, and on exit; keeps the last 30 automatic
  backups. Optional mirror copy to a second folder (USB / cloud-synced folder).
- **Manual backup/restore**: `RESTORE VERIFYONLY` + header check, safety backup of the current DB,
  `SINGLE_USER` → `RESTORE … WITH REPLACE, MOVE` → `MULTI_USER`, then migrations + data-health check.
- Data-health check: ledger vs cached balances, reservations vs open orders, `DBCC CHECKDB`.

## 6. UI (Arabic, RTL, EGP)
Sidebar: لوحة التحكم · مخزن الأقمشة · مبيعات القماش · طلبات التفصيل · المصروفات · التقارير المالية ·
سجل المعاملات · النسخ الاحتياطي · الإعدادات.
- POS-style sale screen: search fabric by SKU/name, keyboard-first, live totals & profit.
- Virtualized tables with search, filters (date range, fabric type, transaction type, category).
- Dashboard: today's KPIs + 30-day revenue/profit chart + low-stock list.
- Reports: daily / weekly / monthly / yearly / custom range, period comparison (A vs B with Δ%),
  drill-down to transactions, export Excel & PDF.
- Confirmation dialogs for reversals, cancellations, restore.

## 7. Implementation phases
1. Scaffold Electron + Vite + React + TS, Tailwind RTL, preload/IPC, SQL Server connection + migrations, backups.
2. Accounting core + services + **Vitest suite covering all 14 required scenarios and edge cases**.
3. Inventory & purchases, Sales (POS), Tailoring, Expenses screens.
4. Dashboard, Reports (periods, comparison, filters), Transaction history, charts.
5. Excel/PDF export, Backup & Restore UI, Settings.
6. E2E (Playwright-Electron): restart persistence, backup → restore; Windows installer build.

## 8. Decisions needing your confirmation (defaults in **bold**)
- **D1 Costing method**: **Weighted average cost** vs FIFO (per-batch).
- **D2 Tailoring timing**: **fabric deducted when order moves to "In Progress" (cutting), reserved at
  creation; revenue & profit recognized when status = "Completed"** — alternative: recognize at "Delivered".
- **D3 Customer-supplied fabric** (العميل جايب القماش): **supported** (order with no stock lines, fabric cost 0).
- **D4 Deposits (عربون)** on tailoring orders: **track payments & remaining balance** (cash only, does not change profit).
- **D5 Week start**: **Saturday**.
- **D6 Users/login**: **single user, no login** (can add PIN lock later).
