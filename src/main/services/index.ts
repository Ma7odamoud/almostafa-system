import { Database, type DbConfig } from '../db/sqlserver'
import { migrate } from '../db/schema'
import { ensureCloudIdRange } from '../sync/idrange'
import { BackupService, type BackupOptions } from './backup'
import { CustomerService } from './customers'
import { ExpenseService } from './expenses'
import { HealthService } from './health'
import { InventoryService } from './inventory'
import { PurchaseService } from './purchases'
import { ReportService } from './reports'
import { SalesService } from './sales'
import { TailoringService } from './tailoring'

export interface Services {
  db: Database
  inventory: InventoryService
  customers: CustomerService
  purchases: PurchaseService
  sales: SalesService
  tailoring: TailoringService
  expenses: ExpenseService
  reports: ReportService
  health: HealthService
  backup: BackupService
  settings: SettingsService
}

export class SettingsService {
  private cache = new Map<string, string>()
  constructor(private db: Database) {}

  async load(): Promise<void> {
    const rows = await this.db.query<{ k: string; v: string }>('SELECT k, v FROM dbo.settings')
    this.cache = new Map(rows.map((r) => [r.k, r.v]))
  }

  get(k: string, fallback = ''): string {
    return this.cache.get(k) ?? fallback
  }

  all(): Record<string, string> {
    return Object.fromEntries(this.cache)
  }

  async set(values: Record<string, string>): Promise<Record<string, string>> {
    await this.db.tx(async (q) => {
      for (const [k, v] of Object.entries(values)) {
        await q.exec(
          `MERGE dbo.settings AS t USING (SELECT @k AS k) AS s ON t.k = s.k
           WHEN MATCHED THEN UPDATE SET v = @v WHEN NOT MATCHED THEN INSERT (k, v) VALUES (@k, @v);`,
          { k, v }
        )
      }
    })
    await this.load()
    return this.all()
  }

  weekStart(): number {
    const n = Number(this.get('week_start', '6'))
    return Number.isInteger(n) && n >= 0 && n <= 6 ? n : 6
  }
}

export async function createServices(cfg: DbConfig, backupOpts: () => BackupOptions): Promise<Services> {
  const db = await Database.open(cfg)
  await migrate(db)
  // a cloud database uploaded before phase 2 still has the shop's identities: move them to the cloud range
  if (cfg.hosted) await ensureCloudIdRange(db)
  const settings = new SettingsService(db)
  await settings.load()
  return {
    db,
    settings,
    inventory: new InventoryService(db),
    customers: new CustomerService(db),
    purchases: new PurchaseService(db),
    sales: new SalesService(db),
    tailoring: new TailoringService(db),
    expenses: new ExpenseService(db),
    reports: new ReportService(db, () => settings.weekStart()),
    health: new HealthService(db),
    backup: new BackupService(db, cfg, backupOpts)
  }
}
