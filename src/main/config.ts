import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app } from 'electron'
import { withMaster, type DbConfig } from './db/sqlserver'
import type { GDriveSettings } from './cloud/service'

export interface AppConfig extends DbConfig {
  backupDir: string
  mirrorDir: string | null
  keepAuto: number
  /** hours between automatic backups while data changes */
  autoBackupHours: number
  /** Google Drive cloud backup (OAuth client of the shop owner's own Google Cloud project) */
  gdrive?: GDriveSettings
}

const DEFAULTS: AppConfig = {
  server: '.\\SQL2025',
  database: 'AlmostafaStore',
  backupDir: 'C:\\ProgramData\\AlmostafaSystem\\Backups',
  mirrorDir: null,
  keepAuto: 30,
  autoBackupHours: 4
}

function configPath(): string {
  return join(app.getPath('userData'), 'config.json')
}

/** Developer/demo override: ALMOSTAFA_DB=AlmostafaStore_Demo runs against another database and never saves config. */
const DB_OVERRIDE = process.env.ALMOSTAFA_DB?.trim() || null

export function loadConfig(): AppConfig & { firstRun: boolean } {
  const p = configPath()
  let cfg: AppConfig & { firstRun: boolean }
  if (!existsSync(p)) cfg = { ...DEFAULTS, firstRun: true }
  else {
    try {
      cfg = { ...DEFAULTS, ...JSON.parse(readFileSync(p, 'utf8')), firstRun: false }
    } catch {
      cfg = { ...DEFAULTS, firstRun: true }
    }
  }
  if (DB_OVERRIDE) cfg.database = DB_OVERRIDE
  return cfg
}

export function saveConfig(cfg: AppConfig): void {
  if (DB_OVERRIDE) return
  const p = configPath()
  mkdirSync(dirname(p), { recursive: true })
  const { server, database, backupDir, mirrorDir, keepAuto, autoBackupHours, gdrive } = cfg
  writeFileSync(p, JSON.stringify({ server, database, backupDir, mirrorDir, keepAuto, autoBackupHours, gdrive }, null, 2), 'utf8')
}

/** First run: find a reachable local SQL Server instance. */
export async function detectServer(preferred: string): Promise<string | null> {
  const candidates = [preferred, '.\\SQL2025', '.\\SQLEXPRESS', '.', '(localdb)\\MSSQLLocalDB'].filter((v, i, a) => a.indexOf(v) === i)
  for (const server of candidates) {
    try {
      await withMaster({ server, database: 'master' }, (m) => m.one('SELECT 1 AS ok'))
      return server
    } catch {
      /* try next */
    }
  }
  return null
}
