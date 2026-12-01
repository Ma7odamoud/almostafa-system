# Almostafa System — نظام المصطفى

**Free, offline store management and accounting for fabric and suit-tailoring shops.**
Arabic (right-to-left) interface, Egyptian pounds, runs on a single Windows PC with Microsoft SQL Server.

> نظام مجاني لإدارة محلات الأقمشة والتفصيل: المخزن، مبيعات القماش، طلبات التفصيل، المصروفات، والتقارير المالية — بالعربي وبالجنيه المصري، ويعمل بدون إنترنت.

![Dashboard](docs/screenshots/dashboard.png)

## Why

Small fabric and tailoring shops in Egypt and the wider Arabic-speaking region mostly run on paper notebooks and
spreadsheets. General POS and accounting tools don't fit how these shops work:

- **Fabric is sold by the meter**, in fractions, and its cost changes with every purchase. Most POS tools assume
  whole items at a fixed cost.
- **A tailoring order is not a sale.** It reserves fabric from stock, takes a deposit, goes through the workshop,
  and only earns its profit when the suit is finished. Generic tools either count the fabric cost twice or lose it,
  so the owner never sees true profit.
- **The owner needs Arabic, Egyptian pounds and offline use**, on one shop computer and without a monthly subscription.

Almostafa System is built around exactly that business.

## Status

Young project, in production at one men's fabric and tailoring store in Egypt since late November 2026.
Issues, ideas and pull requests are welcome, especially from people who run or support similar shops.

## Features

- **Fabric inventory** — stock in meters, weighted-average cost, low-stock alerts, purchases from suppliers,
  physical count corrections, and a full movement history for every fabric.
- **Fabric sales (POS)** — multi-line invoices with live cost and profit, printable customer invoices (cost and profit
  are never printed).
- **Tailoring orders** — fabric from stock or brought by the customer, reservation on order, stock deduction when
  work starts, profit recognised on completion, deposits and payments, and cancellation with fabric return or write-off.
- **Expenses** by category (rent, salaries, transport, …).
- **Reports** — daily, weekly (week starts Saturday), monthly, yearly and custom periods; income statement; period
  comparison; fabric and tailoring performance; export to Excel and PDF.
- **A trustworthy history** — posted records are never edited or deleted; mistakes are fixed by a reversal dated on the
  day of the correction, so past days never change. The database itself enforces this with triggers and constraints.
- **Backups** — automatic local SQL Server backups (on start, every 4 hours with changes, and on exit), one-click
  restore with a safety copy, and optional daily backups to the owner's own Google Drive.

| Inventory | Tailoring orders |
|---|---|
| ![Inventory](docs/screenshots/inventory.png) | ![Tailoring](docs/screenshots/tailoring.png) |
| **Fabric sales** | **Financial reports** |
| ![Sales](docs/screenshots/sales.png) | ![Reports](docs/screenshots/reports.png) |

![Transactions history](docs/screenshots/transactions.png)

*Screenshots use generated demo data.*

## Accounting rules in short

- Money is stored as whole piasters and quantities as whole centimeters: no floating-point rounding errors.
- Fabric cost uses the weighted average at the moment of sale.
- **Net profit = fabric-sales profit + tailoring profit − expenses (± stock count corrections).**
  Buying fabric is not an expense; it becomes a cost when the fabric is sold or used in a suit.
- Fabric used in a tailoring order is counted once, inside that order.

Full design, schema and rules: [docs/DESIGN.md](docs/DESIGN.md).

## Tech stack

Electron, React, TypeScript and Tailwind (Arabic RTL), with Microsoft SQL Server (Express is enough) through
ODBC Driver 18 and Windows authentication. Tests use Vitest against a throwaway database.

## Getting started

Requirements: Windows 10/11, Node.js 20+, SQL Server (the default instance name is `.\SQL2025`) and
ODBC Driver 18 for SQL Server.

**Easiest:** double-click `start-app.cmd`. It installs and builds on first use, then opens the app.

From PowerShell, use `npm.cmd` (Windows' default script policy blocks the plain `npm` command there):

```powershell
npm.cmd install
node node_modules/electron/install.js
npm.cmd run build
npm.cmd start
```

The database `AlmostafaStore` is created on first run. The SQL Server instance and database name can be changed from
the Settings screen. Development with hot reload: `npm.cmd run dev`.

### Try it with demo data

```powershell
npx.cmd tsx scripts/seed-demo.ts                       # builds AlmostafaStore_Demo with 60 days of sample activity
$env:ALMOSTAFA_DB='AlmostafaStore_Demo'; npm.cmd start # runs the app on the demo database
```

The demo never touches the real database. Google Drive backup setup is described in
[docs/GOOGLE_DRIVE_SETUP.md](docs/GOOGLE_DRIVE_SETUP.md).

## Tests

```powershell
npm.cmd test
```

The tests run against a throwaway `AlmostafaStore_Test` database on the same SQL Server instance. They cover the full
business flow: purchase, sale at a different price, stock and profit checks, tailoring reservation, consumption and
profit, expenses, daily/weekly/monthly totals, restart, backup and restore, and reversals. They also cover edge cases:
zero and negative values, insufficient or reserved stock, atomic multi-line failures, cancellations with return or
write-off, double recognition, database-level protection against edits and deletes, Google Drive upload and restore
against a mock server, and data reset.

## Project layout

| Path | What |
|---|---|
| `src/shared/money.ts` | exact integer money (piasters) and quantity (cm) arithmetic, weighted-average cost |
| `src/main/db/schema.ts` | SQL Server schema, constraints, protection triggers, migrations |
| `src/main/accounting/stock.ts` | the only code that changes stock (ledger + cached balances) |
| `src/main/services/*` | inventory, purchases, sales, tailoring, expenses, reports (P&L definition), backup, health checks |
| `src/main/cloud/*` | Google Drive backup (OAuth with PKCE, resumable uploads) |
| `src/main/index.ts` | Electron main process, IPC, automatic backups |
| `src/renderer/src/pages/*` | the app's screens |

Local backups are stored in `C:\ProgramData\AlmostafaSystem\Backups`.

## License

[MIT](LICENSE)
