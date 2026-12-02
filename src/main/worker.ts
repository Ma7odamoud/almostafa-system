/**
 * AlmostafaSync: the background sync on the shop computer (plan §3.14).
 *
 * The same program started with `--sync-worker` runs without a window: it sends the queue and brings the
 * cloud's changes back, every 15 seconds, even when the system is closed. It is started at Windows sign-in
 * by a small script in the user's Startup folder, which starts it again if it ever stops. It runs as the
 * shop's Windows user, so it can read the cloud password saved (encrypted) by the program.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { app } from 'electron'
import { activeDbConfig, cloudDbConfig, loadConfig } from './config'
import type { Queryable } from './db/sqlserver'
import { createServices, type Services } from './services'
import { SyncEngine } from './sync/engine'
import { isRecording } from './sync/queue'

export const WORKER_FLAG = '--sync-worker'
const WORKER_KEY = 'worker_seen'
const TASK_NAME = 'AlmostafaSync'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function logFile(): string {
  return join(app.getPath('userData'), 'sync-worker.log')
}

/** Small log that keeps itself short (the previous part is kept once as .old). */
function wlog(...a: unknown[]): void {
  try {
    const f = logFile()
    mkdirSync(dirname(f), { recursive: true })
    if (existsSync(f) && statSync(f).size > 512 * 1024) renameSync(f, `${f}.old`)
    appendFileSync(f, `${new Date().toISOString()} ${a.map(String).join(' ')}\n`, 'utf8')
  } catch {
    /* logging must never stop the sync */
  }
}

function pidFile(): string {
  return join(app.getPath('userData'), 'sync-worker.pid')
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Only one worker per computer user. */
function claimSingleWorker(): boolean {
  const f = pidFile()
  try {
    const other = Number(readFileSync(f, 'utf8'))
    if (other && other !== process.pid && alive(other)) return false
  } catch {
    /* no worker yet */
  }
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f, String(process.pid), 'utf8')
  return true
}

async function heartbeat(db: Queryable): Promise<void> {
  await db.exec(
    `MERGE dbo.sync_state AS t USING (SELECT @k AS k) AS s ON t.k = s.k
     WHEN MATCHED THEN UPDATE SET v = CONVERT(VARCHAR(19), SYSDATETIME(), 120), updated_at = SYSDATETIME()
     WHEN NOT MATCHED THEN INSERT (k, v) VALUES (@k, CONVERT(VARCHAR(19), SYSDATETIME(), 120));`,
    { k: WORKER_KEY }
  )
}

/** Last time the background sync was alive (from the shop database), or null if never. */
export async function workerLastSeen(db: Queryable): Promise<string | null> {
  const r = await db.one<{ v: string | null }>(`SELECT v FROM dbo.sync_state WHERE k = @k`, { k: WORKER_KEY })
  return r?.v ?? null
}

/** The worker's main loop. Never returns. */
export async function runSyncWorker(): Promise<void> {
  if (!claimSingleWorker()) {
    app.exit(0)
    return
  }
  wlog('started', process.pid)
  let services: Services | null = null
  let engine: SyncEngine | null = null
  let cfgKey = ''
  for (;;) {
    let wait = 15_000
    try {
      const cfg = loadConfig()
      if (cfg.mode !== 'local' || process.env.ALMOSTAFA_DB) {
        wait = 60_000 // home computer or a demo database: nothing to do here
      } else {
        const key = `${cfg.server}|${cfg.database}`
        if (!services || key !== cfgKey) {
          await engine?.close()
          await services?.db.close().catch(() => undefined)
          services = await createServices(activeDbConfig(cfg), () => ({ dir: cfg.backupDir, mirrorDir: cfg.mirrorDir, keepAuto: cfg.keepAuto }))
          cfgKey = key
          const svc = services
          engine = new SyncEngine(() => svc, () => {
            try {
              return cloudDbConfig(loadConfig())
            } catch {
              return null
            }
          }, app.getVersion())
        }
        await heartbeat(services.db)
        if (!(await isRecording(services.db))) wait = 60_000
        else {
          const r = await engine!.sendNow()
          if (r.sent || r.conflicts || r.notices || r.pulled?.rows || r.pulled?.deleted || r.inbox?.done || r.inbox?.rejected)
            wlog('app', r.inbox?.done ?? 0, 'rejected', r.inbox?.rejected ?? 0, 'sent', r.sent, 'conflicts', r.conflicts, 'notices', r.notices, 'pulled', r.pulled?.rows ?? 0, 'deleted', r.pulled?.deleted ?? 0)
          if (r.stoppedReason) {
            wlog('stopped:', r.stoppedReason)
            wait = engine!.retryInMs()
          }
        }
      }
    } catch (e) {
      wlog('error:', (e as Error).message)
      wait = engine?.retryInMs() || 30_000
      if (/تعذر الاتصال بخادم SQL Server/.test((e as Error).message) && services) {
        await services.db.close().catch(() => undefined)
        services = null // the shop database itself is unreachable: reconnect next time
      }
    }
    await sleep(Math.max(5_000, wait))
  }
}

// ---------------------------------------------------------------- installing at Windows sign-in

function startupScript(): string {
  return join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup', `${TASK_NAME}.vbs`)
}

function workerCommand(): string {
  const q = (s: string) => `""${s}""`
  const parts = app.isPackaged ? [q(process.execPath), WORKER_FLAG] : [q(process.execPath), q(app.getAppPath()), WORKER_FLAG]
  return parts.join(' ')
}

export interface WorkerInfo {
  installed: boolean
  running: boolean
  lastSeen: string | null
  logFile: string
}

export async function workerInfo(db: Queryable | null): Promise<WorkerInfo> {
  let running = false
  try {
    const pid = Number(readFileSync(pidFile(), 'utf8'))
    running = !!pid && alive(pid)
  } catch {
    /* not running */
  }
  return { installed: existsSync(startupScript()), running, lastSeen: db ? await workerLastSeen(db) : null, logFile: logFile() }
}

/**
 * Puts the start script in the Startup folder (no administrator rights needed) and starts it now.
 * The script runs the worker hidden, and starts it again 10 seconds after it stops, until it is removed.
 */
export function installWorker(): void {
  if (process.platform !== 'win32') throw new Error('خدمة المزامنة بتشتغل على ويندوز بس')
  const vbs = [
    `' ${TASK_NAME}: background sync of the Almostafa system. Delete this file to stop it.`,
    'Set sh = CreateObject("WScript.Shell")',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'Do While fso.FileExists(WScript.ScriptFullName)',
    `  sh.Run "${workerCommand()}", 0, True`,
    '  WScript.Sleep 10000',
    'Loop',
    ''
  ].join('\r\n')
  const f = startupScript()
  mkdirSync(dirname(f), { recursive: true })
  // UTF-16 with a byte order mark, so any folder name is read correctly
  writeFileSync(f, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(vbs, 'utf16le')]))
  spawn('wscript.exe', [f], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
}

/** Removes the start script (its loop ends) and stops the running worker. */
export function removeWorker(): void {
  const f = startupScript()
  if (existsSync(f)) unlinkSync(f)
  try {
    const pid = Number(readFileSync(pidFile(), 'utf8'))
    if (pid && alive(pid)) process.kill(pid)
  } catch {
    /* not running */
  }
}
