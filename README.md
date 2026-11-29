# نظام المصطفى — إدارة الأقمشة والتفصيل

Desktop POS, inventory and accounting system for a men's fabric & suit-tailoring shop.
Electron + React (Arabic RTL, EGP) on **Microsoft SQL Server** (`.\SQL2025`, database `AlmostafaStore`).

Design, schema and accounting rules: [docs/DESIGN.md](docs/DESIGN.md).

## Run

**Easiest:** double-click `start-app.cmd` (installs and builds on first use, then opens the app).

From PowerShell, use `npm.cmd` — Windows' default script policy blocks the plain `npm` command there:

```powershell
npm.cmd install
node node_modules/electron/install.js
npm.cmd run build
npm.cmd start
```

The real data lives in the SQL Server database `AlmostafaStore`, created on first run.
Development with hot reload: `npm.cmd run dev`.

### Demo / QA (never touches the real database)

```powershell
npx.cmd tsx scripts/seed-demo.ts                       # builds AlmostafaStore_Demo with 60 days of sample activity
$env:ALMOSTAFA_DB='AlmostafaStore_Demo'; npm.cmd start # run the app on the demo database
```

`ALMOSTAFA_SHOTS=<folder>` makes the app screenshot every screen to PNG and quit (UI QA).

## Tests

```powershell
npm.cmd test
```

Runs against a throwaway `AlmostafaStore_Test` database on the same SQL Server instance: the 14 required
business scenarios (purchase → sale at a different price → stock/profit checks → tailoring reservation,
consumption and profit → expenses → daily/weekly/monthly totals → restart → backup/restore → reversal) plus
edge cases (zero/negative values, insufficient & reserved stock, atomic multi-line failure, cancellations with
return or write-off, double recognition, DB-level delete/update protection, price edits not touching history).

## Where things live

| Path | What |
|---|---|
| `src/shared/money.ts` | exact integer money (piasters) / quantity (cm) arithmetic, weighted-average cost |
| `src/main/db/schema.ts` | SQL Server schema, constraints, protection triggers, migrations |
| `src/main/accounting/stock.ts` | the only code that changes stock (ledger + cached balances) |
| `src/main/services/*` | inventory, purchases, sales, tailoring, expenses, reports (P&L definition), backup, health |
| `src/main/index.ts` | Electron main process, IPC, automatic backups |
| `src/renderer/src/pages/*` | the nine screens |

Backups: `C:\ProgramData\AlmostafaSystem\Backups` (automatic on start/every 4 h with changes/exit, plus manual).
