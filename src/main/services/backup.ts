import { execFile } from 'node:child_process'
import { promises as fs, existsSync, mkdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { promisify } from 'node:util'
import type { BackupInfo } from '@shared/types'
import { AppError, withMaster, type Database, type DbConfig } from '../db/sqlserver'

const run = promisify(execFile)

export interface BackupOptions {
  dir: string
  mirrorDir?: string | null
  keepAuto: number
}

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

const KIND_RE = /_(AUTO|MANUAL|SAFETY|IMPORTED)\.bak$/i

/**
 * SQL Server native backups (BACKUP DATABASE … WITH CHECKSUM). The backup folder must be writable
 * by the SQL Server service account, so on first use we grant it Modify on our own folder.
 */
export class BackupService {
  private lastBackupCache: string | null | undefined = undefined

  constructor(
    private db: Database,
    private cfg: DbConfig,
    private opts: () => BackupOptions
  ) {}

  private async serviceAccount(): Promise<string> {
    const r = await this.db.one<{ svc: string | null }>(
      `SELECT TOP 1 service_account AS svc FROM sys.dm_server_services WHERE servicename LIKE 'SQL Server (%'`
    )
    const inst = await this.db.one<{ i: string | null }>(`SELECT CAST(SERVERPROPERTY('InstanceName') AS NVARCHAR(128)) AS i`)
    const fallback = inst?.i ? `NT SERVICE\\MSSQL$${inst.i}` : 'NT SERVICE\\MSSQLSERVER'
    const svc = r?.svc && !/^LocalSystem$/i.test(r.svc) ? r.svc : fallback
    return svc.replace(/^\.\\/, '')
  }

  async ensureDir(dir = this.opts().dir): Promise<void> {
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
    const marker = join(dir, '.acl-ok')
    if (existsSync(marker)) return
    const account = await this.serviceAccount()
    try {
      await run('icacls', [dir, '/grant', `${account}:(OI)(CI)M`], { windowsHide: true })
      await fs.writeFile(marker, account)
    } catch (e) {
      throw new AppError(`تعذر منح خدمة SQL Server صلاحية الكتابة على مجلد النسخ الاحتياطي: ${(e as Error).message}`)
    }
  }

  async backup(kind: 'AUTO' | 'MANUAL' | 'SAFETY'): Promise<BackupInfo> {
    const { dir, mirrorDir } = this.opts()
    await this.ensureDir(dir)
    const file = `${this.cfg.database}_${stamp()}_${kind}.bak`
    const path = join(dir, file)
    await this.db.exec(
      `DECLARE @sql NVARCHAR(MAX) = N'BACKUP DATABASE ' + QUOTENAME(@db) + N' TO DISK = @p WITH INIT, CHECKSUM, NAME = @n';
       EXEC sp_executesql @sql, N'@p NVARCHAR(400), @n NVARCHAR(128)', @p = @path, @n = @name;`,
      { db: this.cfg.database, path, name: `Almostafa ${kind} ${stamp()}` }
    )
    await this.db.exec(`RESTORE VERIFYONLY FROM DISK = @p WITH CHECKSUM`, { p: path })
    if (mirrorDir) {
      try {
        if (!existsSync(mirrorDir)) mkdirSync(mirrorDir, { recursive: true })
        await fs.copyFile(path, join(mirrorDir, file))
      } catch {
        /* mirror is best-effort (USB may be unplugged) */
      }
    }
    if (kind === 'AUTO') await this.prune()
    const info = await this.info(path)
    this.lastBackupCache = info.created
    return info
  }

  private async info(path: string): Promise<BackupInfo> {
    const st = await fs.stat(path)
    const kind = (basename(path).match(KIND_RE)?.[1]?.toUpperCase() ?? 'MANUAL') as BackupInfo['kind']
    return { file: basename(path), path, kind, size: st.size, created: st.mtime.toISOString() }
  }

  async list(): Promise<BackupInfo[]> {
    const { dir } = this.opts()
    if (!existsSync(dir)) {
      this.lastBackupCache = null
      return []
    }
    const files = (await fs.readdir(dir)).filter((f) => f.toLowerCase().endsWith('.bak'))
    const infos = await Promise.all(files.map((f) => this.info(join(dir, f))))
    infos.sort((a, b) => b.created.localeCompare(a.created))
    this.lastBackupCache = infos[0]?.created ?? null
    return infos
  }

  async lastBackupAt(): Promise<string | null> {
    if (this.lastBackupCache !== undefined) return this.lastBackupCache
    const l = await this.list()
    return l[0]?.created ?? null
  }

  private async prune(): Promise<void> {
    const { keepAuto } = this.opts()
    const autos = (await this.list()).filter((b) => b.kind === 'AUTO')
    for (const b of autos.slice(keepAuto)) await fs.unlink(b.path).catch(() => undefined)
  }

  /**
   * Restore: verify → safety backup of current data → single-user → RESTORE WITH REPLACE, MOVE → multi-user.
   * The pool is closed during the restore and reopened afterwards.
   */
  async restore(sourcePath: string): Promise<{ safetyBackup: string }> {
    if (!existsSync(sourcePath)) throw new AppError('ملف النسخة الاحتياطية غير موجود')
    const { dir } = this.opts()
    await this.ensureDir(dir)
    // the SQL Server service must be able to read the file → bring it into our folder
    let path = sourcePath
    if (!sourcePath.toLowerCase().startsWith(dir.toLowerCase())) {
      path = join(dir, `${this.cfg.database}_${stamp()}_IMPORTED.bak`)
      await fs.copyFile(sourcePath, path)
    }
    // validate before touching anything
    try {
      await this.db.exec(`RESTORE VERIFYONLY FROM DISK = @p`, { p: path })
    } catch (e) {
      throw new AppError(`الملف ليس نسخة احتياطية صالحة: ${(e as Error).message}`)
    }
    const files = await this.db.query<{ LogicalName: string; Type: string }>(`RESTORE FILELISTONLY FROM DISK = @p`, { p: path })
    const dataLogical = files.find((f) => f.Type === 'D')?.LogicalName
    const logLogical = files.find((f) => f.Type === 'L')?.LogicalName
    if (!dataLogical || !logLogical) throw new AppError('ملف النسخة الاحتياطية غير مكتمل')
    const current = await this.db.query<{ type_desc: string; physical_name: string }>(
      `SELECT type_desc, physical_name FROM sys.master_files WHERE database_id = DB_ID(@db)`,
      { db: this.cfg.database }
    )
    const dataPath = current.find((f) => f.type_desc === 'ROWS')!.physical_name
    const logPath = current.find((f) => f.type_desc === 'LOG')!.physical_name

    const safety = await this.backup('SAFETY')
    await this.db.close()
    try {
      await withMaster(this.cfg, async (m) => {
        const db = this.cfg.database
        await m.exec(`DECLARE @s NVARCHAR(MAX) = N'ALTER DATABASE ' + QUOTENAME(@db) + N' SET SINGLE_USER WITH ROLLBACK IMMEDIATE'; EXEC(@s);`, { db })
        try {
          await m.exec(
            `DECLARE @s NVARCHAR(MAX) = N'RESTORE DATABASE ' + QUOTENAME(@db) + N' FROM DISK = @p WITH REPLACE, CHECKSUM, MOVE @dl TO @dp, MOVE @ll TO @lp';
             EXEC sp_executesql @s, N'@p NVARCHAR(400), @dl NVARCHAR(128), @dp NVARCHAR(400), @ll NVARCHAR(128), @lp NVARCHAR(400)',
                  @p = @path, @dl = @dataL, @dp = @dataP, @ll = @logL, @lp = @logP;`,
            { db, path, dataL: dataLogical, dataP: dataPath, logL: logLogical, logP: logPath }
          )
        } finally {
          await m.exec(`DECLARE @s NVARCHAR(MAX) = N'ALTER DATABASE ' + QUOTENAME(@db) + N' SET MULTI_USER'; EXEC(@s);`, { db }).catch(() => undefined)
        }
      })
    } finally {
      await this.db.reopen()
    }
    return { safetyBackup: safety.path }
  }
}
