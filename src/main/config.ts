import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { app, safeStorage } from 'electron'
import { withMaster, type DbConfig } from './db/sqlserver'
import type { GDriveSettings } from './cloud/service'

/**
 * Cloud database login. The password is kept encrypted with Windows (DPAPI, through Electron safeStorage):
 * only this Windows user on this computer can read it, and it is never shown again on screen.
 */
export interface CloudDbSettings {
  server: string
  database: string
  user: string
  passwordEnc: string | null
}

/**
 * local = this computer's own SQL Server (the shop computer).
 * cloud = the hosted database directly (the home computer). In this phase the cloud is a copy of the shop,
 *         refreshed by "upload from the shop", so the home computer is view-only.
 */
export type ConnectionMode = 'local' | 'cloud'

export interface AppConfig extends DbConfig {
  mode: ConnectionMode
  cloud?: CloudDbSettings
  backupDir: string
  mirrorDir: string | null
  keepAuto: number
  /** hours between automatic backups while data changes */
  autoBackupHours: number
  /** Google Drive cloud backup (OAuth client of the shop owner's own Google Cloud project) */
  gdrive?: GDriveSettings
}

const DEFAULTS: AppConfig = {
  mode: 'local',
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
  if (DB_OVERRIDE) {
    cfg.database = DB_OVERRIDE
    cfg.mode = 'local' // a demo/test database is always local and never goes to the cloud
  }
  return cfg
}

export function saveConfig(cfg: AppConfig): void {
  if (DB_OVERRIDE) return
  const p = configPath()
  mkdirSync(dirname(p), { recursive: true })
  const { mode, server, database, backupDir, mirrorDir, keepAuto, autoBackupHours, gdrive, cloud } = cfg
  writeFileSync(p, JSON.stringify({ mode, server, database, backupDir, mirrorDir, keepAuto, autoBackupHours, gdrive, cloud }, null, 2), 'utf8')
}

export function encryptSecret(plain: string): string {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('التشفير غير متاح على هذا الجهاز، فما ينفعش نحفظ كلمة السر بأمان')
  return safeStorage.encryptString(plain).toString('base64')
}

function decryptSecret(enc: string): string {
  try {
    return safeStorage.decryptString(Buffer.from(enc, 'base64'))
  } catch {
    throw new Error('ما قدرناش نفك تشفير كلمة سر السحابة على الجهاز ده. اكتبها تاني في شاشة الاتصال بالسحابة')
  }
}

/** Connection settings for the hosted database, or null when they are not filled in yet. */
export function cloudDbConfig(cfg: AppConfig): DbConfig | null {
  const c = cfg.cloud
  if (!c?.server || !c.database || !c.user || !c.passwordEnc) return null
  return { server: c.server, database: c.database, hosted: true, auth: { user: c.user, password: decryptSecret(c.passwordEnc) } }
}

/** The database the app works on: the local one, or the cloud one on the home computer. */
export function activeDbConfig(cfg: AppConfig): DbConfig {
  if (cfg.mode === 'cloud') {
    const c = cloudDbConfig(cfg)
    if (!c) throw new Error('بيانات الاتصال بالسحابة ناقصة. كملها من شاشة الاتصال بالسحابة')
    return c
  }
  return { server: cfg.server, database: cfg.database, driver: cfg.driver }
}

/** First run: find a reachable local SQL Server instance. */
export async function detectServer(preferred: string): Promise<string | null> {
  const candidates = [preferred, '.\\SQL2025', '.\\SQLEXPRESS', '.', '(localdb)\\MSSQLLocalDB'].filter((v, i, a) => a.indexOf(v) === i)
  for (const server of candidates) {
    try {
      await withMaster({ server, database: 'master' }, (m) => m.one('SELECT 1 AS ok'), 3000)
      return server
    } catch {
      /* try next */
    }
  }
  return null
}
