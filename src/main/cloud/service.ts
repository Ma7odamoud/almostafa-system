import { existsSync, promises as fs } from 'node:fs'
import { join } from 'node:path'
import { safeStorage, shell } from 'electron'
import { GoogleDrive, type CloudBackup, type TokenStore } from './gdrive'

export interface GDriveSettings {
  clientId: string
  clientSecret: string
  auto: boolean
  keep: number
  email: string | null
  lastUpload: string | null
}

export interface CloudStatus {
  configured: boolean
  linked: boolean
  email: string | null
  auto: boolean
  keep: number
  lastUpload: string | null
  lastError: string | null
  busy: boolean
  clientIdHint: string | null
}

/** Refresh token encrypted with Windows DPAPI (Electron safeStorage) in the user profile. */
export function dpapiTokenStore(file: string): TokenStore {
  return {
    async load() {
      if (!existsSync(file)) return null
      try {
        return safeStorage.decryptString(await fs.readFile(file))
      } catch {
        return null
      }
    },
    async save(t) {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('التشفير غير متاح على هذا الجهاز — لا يمكن حفظ ربط جوجل بأمان')
      await fs.writeFile(file, safeStorage.encryptString(t))
    },
    async clear() {
      await fs.unlink(file).catch(() => undefined)
    }
  }
}

/**
 * Orchestrates cloud backups: makes a fresh SQL Server backup, uploads it, keeps the last N daily
 * uploads, and restores by downloading into the local backup folder and running the normal restore.
 */
export class CloudBackupService {
  readonly drive: GoogleDrive
  private lastError: string | null = null
  private busy = false

  constructor(
    private settings: () => GDriveSettings | undefined,
    private saveSettings: (s: GDriveSettings) => void,
    userDataDir: string,
    private localBackup: (kind: 'AUTO' | 'MANUAL') => Promise<{ path: string }>,
    private localRestore: (path: string) => Promise<unknown>,
    private backupDir: () => string,
    private database: () => string
  ) {
    this.drive = new GoogleDrive(
      () => {
        const s = this.settings()
        return s ? { clientId: s.clientId, clientSecret: s.clientSecret } : null
      },
      dpapiTokenStore(join(userDataDir, 'gdrive.token')),
      (url) => shell.openExternal(url)
    )
  }

  private current(): GDriveSettings {
    return this.settings() ?? { clientId: '', clientSecret: '', auto: true, keep: 30, email: null, lastUpload: null }
  }

  async status(): Promise<CloudStatus> {
    const s = this.current()
    return {
      configured: !!(s.clientId && s.clientSecret),
      linked: await this.drive.isLinked(),
      email: s.email,
      auto: s.auto,
      keep: s.keep,
      lastUpload: s.lastUpload,
      lastError: this.lastError,
      busy: this.busy,
      clientIdHint: s.clientId ? `${s.clientId.slice(0, 12)}…` : null
    }
  }

  configure(clientId: string, clientSecret: string): void {
    const id = clientId.trim()
    const secret = clientSecret.trim()
    if (!/\.apps\.googleusercontent\.com$/.test(id)) throw new Error('Client ID غير صحيح — يجب أن ينتهي بـ .apps.googleusercontent.com')
    if (secret.length < 10) throw new Error('Client Secret غير صحيح')
    this.saveSettings({ ...this.current(), clientId: id, clientSecret: secret })
  }

  setOptions(auto: boolean, keep: number): void {
    this.saveSettings({ ...this.current(), auto, keep: Math.min(365, Math.max(3, Math.round(keep))) })
  }

  async link(): Promise<string> {
    const email = await this.drive.link()
    this.saveSettings({ ...this.current(), email })
    this.lastError = null
    return email
  }

  async unlink(): Promise<void> {
    await this.drive.unlink()
    this.saveSettings({ ...this.current(), email: null })
  }

  async upload(kind: 'AUTO' | 'MANUAL'): Promise<CloudBackup> {
    if (this.busy) throw new Error('عملية رفع أخرى جارية الآن')
    this.busy = true
    try {
      const local = await this.localBackup(kind)
      const up = await this.drive.upload(local.path, kind)
      this.saveSettings({ ...this.current(), lastUpload: new Date().toISOString() })
      if (kind === 'AUTO') await this.drive.prune(this.current().keep).catch(() => 0)
      this.lastError = null
      return up
    } catch (e) {
      this.lastError = (e as Error).message
      throw e
    } finally {
      this.busy = false
    }
  }

  /** Daily automatic upload; safe to call often (does nothing until 24 h have passed). */
  async maybeDaily(): Promise<boolean> {
    const s = this.current()
    if (!s.auto || !s.clientId || this.busy || !(await this.drive.isLinked())) return false
    if (s.lastUpload && Date.now() - new Date(s.lastUpload).getTime() < 24 * 3600_000) return false
    await this.upload('AUTO')
    return true
  }

  list(): Promise<CloudBackup[]> {
    return this.drive.list()
  }

  async restore(fileId: string, name: string): Promise<void> {
    if (this.busy) throw new Error('عملية أخرى جارية الآن')
    this.busy = true
    try {
      const safeName = name.replace(/[^\w.-]/g, '_').replace(/\.bak$/i, '')
      await fs.mkdir(this.backupDir(), { recursive: true })
      const dest = join(this.backupDir(), `${this.database()}_${safeName}_IMPORTED.bak`)
      await this.drive.download(fileId, dest)
      await this.localRestore(dest)
    } finally {
      this.busy = false
    }
  }
}
