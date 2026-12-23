import { dirname, join } from 'node:path'
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { today } from '@shared/dates'
import type { AppStatus } from '@shared/types'
import { activeDbConfig, cloudDbConfig, detectServer, encryptSecret, loadConfig, saveConfig, type AppConfig, type ConnectionMode } from './config'
import { CloudDatabase } from './cloud/clouddb'
import { Database } from './db/sqlserver'
import type { ReportExportInput } from './exporter'
import { SCHEMA_VERSION } from './db/schema'
import { createServices, type Services } from './services'
import { CloudBackupService } from './cloud/service'
import { htmlToPng, invoiceHtml, measurementSlipHtml, printHtml } from './printing'
import { resetAllData } from './reset'
import { OPS, isOpKind, recordOp, type OpKind } from './sync/ops'
import { isRecording, setRecording, shopIsSyncing } from './sync/queue'
import { SyncEngine } from './sync/engine'
import { dropRefused, markReviewed, openInCloud, refusedInShop, retryRefused, type ConflictItem } from './sync/conflicts'
import { WORKER_FLAG, installWorker, removeWorker, runSyncWorker, workerInfo } from './worker'

let services: Services | null = null
let connectError: string | null = null
let config: AppConfig = loadConfig()
let win: BrowserWindow | null = null
let dirty = false
let lastAutoBackup = 0
let quitting = false
const IS_WORKER = process.argv.includes(WORKER_FLAG)
/** Shop computer with sync switched on: every change also goes to the operation queue. */
let syncRecording = false
/** A step that must not mix with new changes (starting the sync, a full upload) is running. */
let syncBusy: string | null = null
/**
 * Home computer: it may record changes once the shop computer syncs (its changes then reach the shop).
 * Before that the cloud is replaced by every upload from the shop, so the home computer only reads.
 */
let homeCanWrite = false

function safeCloudConfig(): ReturnType<typeof cloudDbConfig> {
  try {
    return cloudDbConfig(config)
  } catch {
    return null
  }
}

const sync = new SyncEngine(
  () => (config.mode === 'local' ? services : null),
  safeCloudConfig,
  app.getVersion(),
  () => {
    if (win && !win.isDestroyed()) win.webContents.send('sync:data-changed')
  }
)

/** Runs a step while new changes are held back (they could be lost between the copy and the queue). */
async function exclusive<T>(label: string, fn: () => Promise<T>): Promise<T> {
  if (syncBusy) throw new Error(`استنى لحظة: ${syncBusy}`)
  syncBusy = label
  try {
    return await fn()
  } finally {
    syncBusy = null
  }
}

/** Console + a small file in the app data folder (kept short: the previous part is kept once as .old). */
const log = (...a: unknown[]) => {
  console.log('[almostafa]', ...a)
  try {
    const f = join(app.getPath('userData'), 'main.log')
    mkdirSync(dirname(f), { recursive: true })
    if (existsSync(f) && statSync(f).size > 1_000_000) renameSync(f, f + '.old')
    const line = a.map((x) => (x instanceof Error ? (x.stack ?? x.message) : typeof x === 'string' ? x : JSON.stringify(x))).join(' ')
    appendFileSync(f, `${new Date().toISOString()} ${line}\n`)
  } catch {
    /* logging must never break the app */
  }
}
process.on('uncaughtException', (e) => log('uncaught exception', e))
process.on('unhandledRejection', (e) => log('unhandled rejection', e instanceof Error ? e : String(e)))

let connecting: Promise<void> | null = null

async function connect(): Promise<void> {
  let run!: Promise<void>
  run = (async () => {
    try {
      if (services) await services.db.close().catch(() => undefined)
      services = null
      const first = loadConfig()
      if (first.firstRun) {
        const found = await detectServer(config.server)
        if (found) {
          config.server = found
          saveConfig(config)
        }
      }
      services = await createServices(activeDbConfig(config), () => ({ dir: config.backupDir, mirrorDir: config.mirrorDir, keepAuto: config.keepAuto }))
      connectError = null
      // demo databases never record; the home computer writes to the cloud directly
      syncRecording = config.mode === 'local' && !process.env.ALMOSTAFA_DB && (await isRecording(services.db))
      homeCanWrite = config.mode === 'cloud' && (await shopIsSyncing(services.db))
      log('connected', config.mode, config.mode === 'cloud' ? config.cloud?.database : `${config.server} ${config.database}`)
      if (config.mode === 'local') {
        if (syncRecording) setTimeout(() => { if (services && syncRecording && config.mode === 'local' && !syncBusy) sync.kick() }, 3_000)
        setTimeout(() => void startupBackup(), 30_000)
      }
    } catch (e) {
      connectError = (e as Error).message
      services = null
      syncRecording = false
      log('connect failed', connectError)
    } finally {
      if (connecting === run) connecting = null
    }
  })()
  connecting = run
  return run
}

async function startupBackup(): Promise<void> {
  if (!services) return
  try {
    const last = await services.backup.lastBackupAt()
    if (!last || Date.now() - new Date(last).getTime() > 12 * 3600_000) {
      await services.backup.backup('AUTO')
      log('startup backup done')
    }
    lastAutoBackup = Date.now()
  } catch (e) {
    log('startup backup failed', (e as Error).message)
  }
  await dailyCloud()
}

setInterval(
  async () => {
    if (!services || !dirty || config.mode !== 'local') return
    if (Date.now() - lastAutoBackup < config.autoBackupHours * 3600_000) return
    try {
      await services.backup.backup('AUTO')
      dirty = false
      lastAutoBackup = Date.now()
    } catch (e) {
      log('auto backup failed', (e as Error).message)
    }
  },
  10 * 60_000
)

function need(): Services {
  if (!services) throw new Error(connectError ?? 'لا يوجد اتصال بقاعدة البيانات')
  return services
}

// ---------------------------------------------------------------- Google Drive cloud backup
let cloud: CloudBackupService | null = null
function getCloud(): CloudBackupService {
  if (!cloud)
    cloud = new CloudBackupService(
      () => config.gdrive,
      (g) => {
        config = { ...config, gdrive: g }
        saveConfig(config)
      },
      app.getPath('userData'),
      (kind) => need().backup.backup(kind),
      async (path) => {
        await need().backup.restore(path)
        await connect() // re-run migrations & reload settings on the restored database
        if (services && syncRecording) {
          await setRecording(services.db, false)
          syncRecording = false
        }
      },
      () => config.backupDir,
      () => config.database
    )
  return cloud
}

async function dailyCloud(): Promise<void> {
  if (!services || config.mode !== 'local') return
  try {
    if (await getCloud().maybeDaily()) log('daily cloud backup uploaded')
  } catch (e) {
    log('daily cloud backup failed', (e as Error).message)
  }
}
setInterval(() => void dailyCloud(), 60 * 60_000)

// sends anything still waiting and picks up incoming mobile deliveries/orders (every 20 seconds)
setInterval(() => {
  if (services && syncRecording && config.mode === 'local' && !syncBusy) sync.kick()
}, 20_000)

async function status(): Promise<AppStatus> {
  if (connecting) await connecting
  let lastBackup: string | null = null
  try {
    lastBackup = services && config.mode === 'local' ? await services.backup.lastBackupAt() : null
  } catch {
    /* ignore */
  }
  return {
    connected: !!services,
    error: connectError,
    mode: config.mode,
    viewOnly: config.mode === 'cloud' && !homeCanWrite,
    server: config.mode === 'cloud' ? (config.cloud?.server ?? '') : config.server,
    database: config.mode === 'cloud' ? (config.cloud?.database ?? '') : config.database,
    schemaVersion: services ? SCHEMA_VERSION : null,
    lastBackup,
    backupDir: config.backupDir,
    mirrorDir: config.mirrorDir,
    shopName: services?.settings.get('shop_name') ?? 'المصطفى',
    weekStart: services?.settings.weekStart() ?? 6,
    sync: await syncLine()
  }
}

async function syncLine(): Promise<AppStatus['sync']> {
  if (!services || !syncRecording || config.mode !== 'local') return null
  try {
    const st = await sync.status()
    return { pending: st.pending, conflict: st.conflict, online: st.lastAttemptAt ? !st.lastError : null, lastError: st.lastError }
  } catch {
    return null
  }
}

async function saveDialog(defaultName: string, ext: 'xlsx' | 'pdf'): Promise<string | null> {
  const r = await dialog.showSaveDialog(win!, {
    defaultPath: join(app.getPath('documents'), defaultName),
    filters: [ext === 'xlsx' ? { name: 'Excel', extensions: ['xlsx'] } : { name: 'PDF', extensions: ['pdf'] }]
  })
  return r.canceled || !r.filePath ? null : r.filePath
}

type Handler = (arg: any) => Promise<unknown>

// ---------------------------------------------------------------- cloud database
function cloudSettingsView() {
  const c = config.cloud
  return {
    mode: config.mode,
    server: c?.server ?? '',
    database: c?.database ?? '',
    user: c?.user ?? '',
    hasPassword: !!c?.passwordEnc,
    localDatabase: config.database,
    demo: !!process.env.ALMOSTAFA_DB
  }
}

/** Opens the cloud database for one task (check / upload / compare) and always closes it. */
async function withCloud<T>(fn: (c: CloudDatabase) => Promise<T>): Promise<T> {
  const cfg = cloudDbConfig(config)
  if (!cfg) throw new Error('اكتب بيانات الاتصال بالسحابة واحفظها الأول')
  const c = await CloudDatabase.open(cfg)
  try {
    return await fn(c)
  } finally {
    await c.close().catch(() => undefined)
  }
}

/** Upload and compare need the shop's own database, even if this screen is opened elsewhere. */
function localDb(): Database {
  if (config.mode !== 'local') throw new Error('الرفع والمقارنة من جهاز المحل بس، والسيستم عليه متصل بقاعدة المحل')
  return need().db
}

/**
 * A data-changing command. On the shop computer, once sync recording is switched on, it runs as a recorded
 * operation: its effects and its queue row are saved in one transaction.
 */
function op(kind: OpKind): Handler {
  return (a: unknown) => {
    const s = need()
    if (syncBusy) throw new Error(`استنى لحظة وجرب تاني: ${syncBusy}`)
    if (syncRecording && PERMANENT_DELETES.has(kind)) return deleteOnline(s, kind, a)
    if (syncRecording)
      return recordOp(s, kind, a, 'SHOP', app.getVersion()).then((r) => {
        sync.kick() // send it right away when there is internet
        return r
      })
    return (OPS[kind] as (s: Services, a: unknown) => Promise<unknown>)(s, a)
  }
}

/**
 * A permanent delete is not a movement that can be added up later: on the shop computer it is only
 * allowed while the cloud is reachable and everything before it was sent, and it is sent right away.
 */
const PERMANENT_DELETES = new Set<OpKind>(['fabrics.remove', 'types.remove', 'customers.remove', 'customers.merge'])
async function deleteOnline(s: Services, kind: OpKind, a: unknown): Promise<unknown> {
  const before = await sync.sendNow().catch((e: Error) => ({ stoppedReason: e.message }) as { stoppedReason: string | null })
  const st = await sync.status()
  if (before.stoppedReason || st.pending > 0)
    throw new Error(
      kind === 'customers.remove' || kind === 'customers.merge'
        ? 'مسح ودمج العملاء محتاج النت شغال وكل العمليات اللي قبله وصلت السحابة. جرب تاني لما النت يرجع.'
        : 'المسح النهائي محتاج النت شغال وكل العمليات اللي قبله وصلت السحابة. جرب تاني لما النت يرجع، أو أرشف الصنف بدل المسح.'
    )
  const r = await recordOp(s, kind, a, 'SHOP', app.getVersion())
  await sync.sendNow().catch(() => undefined)
  return r
}

/** Every IPC method. Names not listed in READ_ONLY mark data as changed (for automatic backups). */
const handlers: Record<string, Handler> = {
  // app
  'app.status': () => status(),
  'app.reconnect': async (a: { server: string; database: string }) => {
    config = { ...config, server: a.server.trim(), database: a.database.trim() }
    await connect()
    if (services) saveConfig(config)
    return status()
  },
  'app.openPath': async (p: string) => shell.openPath(p),
  'app.chooseFolder': async () => {
    const r = await dialog.showOpenDialog(win!, { properties: ['openDirectory', 'createDirectory'] })
    return r.canceled ? null : r.filePaths[0]
  },
  // cloud database
  'clouddb.get': async () => cloudSettingsView(),
  'clouddb.save': async (a: { server: string; database: string; user: string; password?: string }) => {
    const server = String(a.server ?? '').trim()
    const database = String(a.database ?? '').trim()
    const user = String(a.user ?? '').trim()
    if (!server || !database || !user) throw new Error('اكتب عنوان السيرفر واسم القاعدة واسم المستخدم')
    if (!/^[A-Za-z0-9_]+$/.test(database)) throw new Error('اسم القاعدة غير صالح')
    const passwordEnc = a.password ? encryptSecret(a.password) : (config.cloud?.passwordEnc ?? null)
    if (!passwordEnc) throw new Error('اكتب كلمة السر')
    config = { ...config, cloud: { server, database, user, passwordEnc } }
    saveConfig(config)
    return cloudSettingsView()
  },
  'clouddb.check': () => withCloud((c) => c.check(config.mode === 'local' && services ? services.db : undefined)),
  'clouddb.preview': () => withCloud((c) => c.preview(localDb(), config.database)),
  'clouddb.upload': (a: { confirm: string }) =>
    exclusive('جاري رفع نسخة كاملة للسحابة', async () => {
      const r = await withCloud((c) => c.uploadFrom(localDb(), config.database, String(a?.confirm ?? '')))
      // the cloud now holds everything, including what was waiting in the queue
      if (syncRecording && r.equal) await sync.afterUpload()
      return r
    }),
  'clouddb.downloadPreview': () => withCloud((c) => c.downloadPreview(localDb(), config.database)),
  'clouddb.download': (a: { confirm: string; requeueFailedInbox?: boolean }) =>
    exclusive('جاري سحب نسخة كاملة من السحابة', async () => {
      const s = need()
      await s.backup.backup('SAFETY').catch(() => undefined)
      const r = await withCloud((c) =>
        c.downloadTo(localDb(), config.database, String(a?.confirm ?? ''), {
          requeueFailedInbox: a?.requeueFailedInbox !== false
        })
      )
      await sync.resetQueue()
      syncRecording = true
      if (r.requeuedInbox > 0) {
        await sync.sendNow().catch(() => undefined)
      }
      win?.webContents.send('sync:dataChanged')
      return r
    }),
  // sync (shop computer)
  'sync.status': () => (config.mode === 'local' ? sync.status() : Promise.resolve(null)),
  'sync.start': () =>
    exclusive('جاري بدء المزامنة', async () => {
      localDb()
      if (process.env.ALMOSTAFA_DB) throw new Error('نسخة التجربة ما تتزامنش مع السحابة')
      const st = await sync.start(config.database)
      syncRecording = st.recording
      return st
    }),
  'sync.worker': () => workerInfo(config.mode === 'local' ? (services?.db ?? null) : null),
  'sync.workerInstall': async () => {
    localDb()
    if (process.env.ALMOSTAFA_DB) throw new Error('نسخة التجربة ما تتزامنش مع السحابة')
    installWorker()
    return workerInfo(services?.db ?? null)
  },
  'sync.workerRemove': async () => {
    removeWorker()
    return workerInfo(services?.db ?? null)
  },
  // sync conflicts
  'conflicts.list': async (): Promise<{ items: ConflictItem[]; cloudError: string | null }> => {
    const s = need()
    if (config.mode === 'cloud') return { items: await openInCloud(s.db, true), cloudError: null }
    const items = await refusedInShop(s)
    if (!syncRecording) return { items, cloudError: null }
    try {
      items.push(...(await openInCloud((await sync.openCloud()).db, false)))
      return { items, cloudError: null }
    } catch (e) {
      return { items, cloudError: (e as Error).message }
    }
  },
  'conflicts.retry': async (a: { seq: number }) => {
    localDb()
    await retryRefused(need(), await sync.openCloud(), Number(a.seq))
    await sync.sendNow().catch(() => undefined)
    return true
  },
  'conflicts.drop': (a: { seq: number }) =>
    exclusive('جاري إلغاء العملية', async () => {
      localDb()
      const r = await dropRefused(need(), await sync.openCloud(), Number(a.seq))
      await sync.sendNow().catch(() => undefined)
      return r
    }),
  'conflicts.review': async (a: { id: number }) => {
    const db = config.mode === 'cloud' ? need().db : (await sync.openCloud()).db
    await markReviewed(db, Number(a.id), config.mode === 'cloud' ? 'HOME' : 'SHOP')
    return true
  },
  'sync.send': async () => {
    localDb()
    await sync.sendNow()
    return sync.status()
  },
  'clouddb.compare': () => withCloud((c) => c.compareWith(localDb())),
  'clouddb.setMode': async (a: { mode: ConnectionMode }) => {
    const mode: ConnectionMode = a?.mode === 'cloud' ? 'cloud' : 'local'
    if (mode === 'cloud' && process.env.ALMOSTAFA_DB) throw new Error('نسخة التجربة ما تتوصلش بالسحابة')
    if (mode === 'cloud' && !cloudDbConfig(config)) throw new Error('اكتب بيانات الاتصال بالسحابة واحفظها الأول')
    const previous = config.mode
    config = { ...config, mode }
    await connect()
    if (!services) {
      const err = connectError
      config = { ...config, mode: previous }
      await connect()
      throw new Error(`تعذر الاتصال: ${err}`)
    }
    saveConfig(config)
    return status()
  },
  // settings
  'settings.get': async () => need().settings.all(),
  'settings.set': op('settings.set'),
  // inventory
  'fabrics.list': (a) => need().inventory.list(a ?? {}),
  'fabrics.get': (id: number) => need().inventory.get(id),
  'fabrics.create': op('fabrics.create'),
  'fabrics.update': op('fabrics.update'),
  'fabrics.remove': op('fabrics.remove'),
  'fabrics.archive': op('fabrics.archive'),
  'fabrics.website': op('fabrics.website'),
  'fabrics.adjust': op('fabrics.adjust'),
  'fabrics.movements': (a: { fabricId: number | null; filter: unknown }) => need().inventory.movements(a.fabricId, (a.filter ?? {}) as never),
  'types.list': () => need().inventory.types(),
  'types.save': op('types.save'),
  'types.remove': op('types.remove'),
  'suppliers.list': (all?: boolean) => need().inventory.suppliers(!!all),
  'suppliers.save': op('suppliers.save'),
  'suppliers.archive': op('suppliers.archive'),
  'customers.list': (a?: string | { search?: string | null; page?: number; pageSize?: number }) =>
    typeof a === 'object' && a !== null ? need().customers.list(a) : need().customers.lookup(a),
  'customers.get': (id: number) => need().customers.get(id),
  'customers.save': op('customers.save'),
  'customers.remove': op('customers.remove'),
  'customers.merge': op('customers.merge'),
  'customers.duplicates': () => need().customers.duplicates(),
  /** measurement slip: paper (print dialog) or a picture saved where the user chooses */
  'customers.print': async (a: { id: number; as?: 'paper' | 'image'; scope?: 'both' | 'jacket' | 'trouser' }) => {
    const s = need()
    const c = await s.customers.get(a.id)
    const html = measurementSlipHtml(c, { name: s.settings.get('shop_name'), phone: s.settings.get('shop_phone') }, a.scope ?? 'both')
    if (a.as !== 'image') return printHtml(html)
    const png = await htmlToPng(html)
    const safe = c.name.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'customer'
    const r = await dialog.showSaveDialog(win!, {
      title: 'حفظ ورقة المقاسات كصورة',
      defaultPath: join(app.getPath('pictures'), `مقاسات ${safe}.png`),
      filters: [{ name: 'PNG', extensions: ['png'] }]
    })
    if (r.canceled || !r.filePath) return null
    const { writeFile } = await import('node:fs/promises')
    await writeFile(r.filePath, png)
    void shell.showItemInFolder(r.filePath)
    return r.filePath
  },
  // purchases
  'purchases.create': op('purchases.create'),
  'purchases.reverse': op('purchases.reverse'),
  'purchases.get': (id: number) => need().purchases.get(id),
  'purchases.list': (a) => need().purchases.list(a ?? {}),
  // sales
  'sales.create': op('sales.create'),
  'sales.reverse': op('sales.reverse'),
  'sales.get': (id: number) => need().sales.get(id),
  'sales.print': async (id: number) => {
    const s = need()
    const sale = await s.sales.get(id)
    return printHtml(
      invoiceHtml(sale, {
        name: s.settings.get('shop_name'),
        phone: s.settings.get('shop_phone'),
        address: s.settings.get('shop_address'),
        footer: s.settings.get('invoice_footer')
      })
    )
  },
  'sales.list': (a) => need().sales.list(a ?? {}),
  // tailoring
  'tailoring.save': op('tailoring.save'),
  'tailoring.status': op('tailoring.status'),
  'tailoring.complete': op('tailoring.complete'),
  'tailoring.cancel': op('tailoring.cancel'),
  'tailoring.adjust': op('tailoring.adjust'),
  'tailoring.payment': op('tailoring.payment'),
  'tailoring.get': (id: number) => need().tailoring.get(id),
  'tailoring.list': (a) => need().tailoring.list(a ?? {}),
  // expenses
  'expenses.create': op('expenses.create'),
  'expenses.reverse': op('expenses.reverse'),
  'expenses.list': (a) => need().expenses.list(a ?? {}),
  'expenses.totals': (a) => need().expenses.totals(a),
  'categories.list': (all?: boolean) => need().expenses.categories(!!all),
  'categories.save': op('categories.save'),
  'categories.archive': op('categories.archive'),
  // reports
  'reports.summary': (a) => need().reports.summary(a),
  'reports.series': (a) => need().reports.series(a),
  'reports.fabrics': (a) => need().reports.fabricPerformance(a),
  'reports.fabricStats': (a) => need().reports.fabricStatistics(a ?? {}),
  'reports.categories': (a) => need().reports.expensesByCategory(a),
  'reports.tailoring': (a) => need().reports.tailoringPerformance(a),
  'reports.inventory': () => need().reports.inventory(),
  'reports.compare': (a: { a: { from: string; to: string }; b: { from: string; to: string } }) => need().reports.compare(a.a, a.b),
  'reports.transactions': (a) => need().reports.transactions(a ?? {}),
  'dashboard.get': async () => {
    const s = need()
    const t = today()
    const month = { from: `${t.slice(0, 7)}-01`, to: t }
    const [monthSum, inventory, lowStock, dueOrders, openRow, pendingDeposits] = await Promise.all([
      s.reports.summary(month),
      s.reports.inventory(),
      s.inventory.list({ lowStockOnly: true }),
      s.tailoring.due(3),
      s.db.one<{ n: number }>(`SELECT COUNT(*) AS n FROM dbo.tailoring_orders WHERE status IN ('PENDING', 'IN_PROGRESS')`),
      s.reports.pendingDeposits()
    ])
    return { month: monthSum, inventory, lowStock, dueOrders, openOrdersCount: openRow?.n ?? 0, pendingDeposits }
  },
  // export
  'export.report': async (a: ReportExportInput & { format: 'xlsx' | 'pdf' }) => {
    const path = await saveDialog(`تقرير ${a.from} إلى ${a.to}.${a.format}`, a.format)
    if (!path) return null
    const { collectReport, exportExcel, exportPdf } = await import('./exporter')
    const data = await collectReport(need(), a)
    if (a.format === 'xlsx') await exportExcel(data, path)
    else await exportPdf(data, path)
    void shell.openPath(path)
    return path
  },
  // backup
  'backup.list': () => need().backup.list(),
  'backup.create': () => need().backup.backup('MANUAL'),
  'backup.restore': async (path?: string) => {
    let file = path
    if (!file) {
      const r = await dialog.showOpenDialog(win!, { filters: [{ name: 'SQL Server Backup', extensions: ['bak'] }], properties: ['openFile'] })
      if (r.canceled || !r.filePaths[0]) return null
      file = r.filePaths[0]
    }
    const s = need()
    const res = await s.backup.restore(file)
    await connect() // re-run migrations & reload settings on the restored database
    if (services && syncRecording) {
      await setRecording(services.db, false)
      syncRecording = false
    }
    return res
  },
  'backup.setDirs': async (a: { mirrorDir: string | null; autoBackupHours?: number; keepAuto?: number }) => {
    config = { ...config, mirrorDir: a.mirrorDir || null, autoBackupHours: a.autoBackupHours ?? config.autoBackupHours, keepAuto: a.keepAuto ?? config.keepAuto }
    saveConfig(config)
    return status()
  },
  'backup.openFolder': async () => shell.openPath(config.backupDir),
  'health.check': (deep?: boolean) => need().health.check(!!deep && config.mode === 'local'),
  'system.reset': async (a: { keepCatalog: boolean; confirm: string }) => {
    // with the sync on, wiping the shop would not wipe the cloud, and the next pull would bring it all back
    if (syncRecording) throw new Error('مسح كل البيانات مقفول بعد ما المزامنة بدأت. لو محتاج تبدأ من جديد، كلمني الأول.')
    const res = await resetAllData(need(), config, { keepCatalog: !!a.keepCatalog, confirm: String(a.confirm ?? '') })
    await connect()
    if (!services) throw new Error(`تم المسح لكن تعذر الاتصال بقاعدة البيانات الجديدة: ${connectError}`)
    return res
  },
  // Google Drive
  'cloud.status': () => getCloud().status(),
  'cloud.configure': async (a: { clientId: string; clientSecret: string }) => (getCloud().configure(a.clientId, a.clientSecret), getCloud().status()),
  'cloud.options': async (a: { auto: boolean; keep: number }) => (getCloud().setOptions(a.auto, a.keep), getCloud().status()),
  'cloud.link': async () => {
    const email = await getCloud().link()
    win?.focus()
    void dailyCloud()
    return email
  },
  'cloud.unlink': () => getCloud().unlink(),
  'cloud.upload': () => getCloud().upload('MANUAL'),
  'cloud.list': () => getCloud().list(),
  'cloud.restore': (a: { id: string; name: string }) => getCloud().restore(a.id, a.name)
}

const READ_ONLY = /^cloud\.|^clouddb\.|^app\.|\.(list|get|status|summary|series|fabrics|fabricStats|categories|tailoring|inventory|compare|transactions|movements|totals|check|print|duplicates|openPath|openFolder|chooseFolder)$|^dashboard\.|^export\.|^backup\.(create|list)/

/**
 * Home computer (cloud mode), phase 1: the cloud is a copy of the shop, replaced at each upload from the shop,
 * so anything written here would be lost. Only reading, reports, exports and the connection screen work.
 * Backups, restore, reset and Google Drive belong to the shop computer.
 */
const VIEW_ONLY_MESSAGE = 'جهاز البيت للعرض بس لحد ما المزامنة تبدأ على جهاز المحل: السحابة لسه بتتبدل مع كل رفع من المحل، فأي تعديل هنا هيضيع. سجل من جهاز المحل.'
const SHOP_ONLY_MESSAGE = 'دي من جهاز المحل بس.'
function allowedInCloudMode(method: string): string | null {
  // backups, restore, reset, Google Drive and the sync itself belong to the shop computer
  if (/^(backup|cloud|system)\./.test(method) || method === 'app.reconnect' || (/^sync\./.test(method) && method !== 'sync.status'))
    return SHOP_ONLY_MESSAGE
  if (READ_ONLY.test(method)) return null
  if (isOpKind(method) && homeCanWrite) return null
  if (method === 'conflicts.review') return null // the home computer can mark an item as reviewed
  if (/^conflicts\./.test(method)) return 'القرار ده من جهاز المحل، لأن العملية مستنية هناك.'
  return VIEW_ONLY_MESSAGE
}

ipcMain.handle('api', async (_e, method: string, arg: unknown) => {
  const h = handlers[method]
  if (!h) return { ok: false, error: `Unknown method ${method}` }
  if (config.mode === 'cloud') {
    const refused = allowedInCloudMode(method)
    if (refused) return { ok: false, error: refused }
  }
  const started = Date.now()
  const slow = setTimeout(() => log(`still waiting for ${method} after 10s`), 10_000)
  try {
    const data = await h(arg)
    if (!READ_ONLY.test(method)) dirty = true
    return { ok: true, data }
  } catch (e) {
    const err = e as Error & { issues?: { message: string }[] }
    const message = err.issues?.length ? err.issues.map((i) => i.message).join('، ') : err.message
    if (err.name !== 'AppError' && !err.issues) log(method, 'failed:', err.stack ?? err.message)
    return { ok: false, error: message }
  } finally {
    clearTimeout(slow)
    const ms = Date.now() - started
    if (ms > 5000) log(`${method} took ${(ms / 1000).toFixed(1)}s`)
  }
})

function createWindow(): void {
  win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 680,
    show: false,
    title: 'نظام المصطفى — الأقمشة والتفصيل',
    backgroundColor: '#f4f6fa',
    autoHideMenuBar: true,
    webPreferences: { preload: join(__dirname, '../preload/index.js'), sandbox: false, contextIsolation: true, nodeIntegration: false }
  })
  const w = win
  w.on('closed', () => {
    if (win === w) win = null
  })
  w.once('ready-to-show', () => {
    if (w.isDestroyed()) return
    if (process.env.ALMOSTAFA_SHOTS) {
      w.show()
      void captureScreens(process.env.ALMOSTAFA_SHOTS)
      return
    }
    w.maximize()
    w.show()
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    // only the Google Cloud Console / Drive help links are opened, and in the user's own browser
    if (/^https:\/\/(console\.cloud\.google\.com|drive\.google\.com|wa\.me)\//.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
}

/** Developer QA: ALMOSTAFA_SHOTS=<dir> captures every screen to PNG, then quits. */
async function captureScreens(dir: string): Promise<void> {
  const { mkdirSync, writeFileSync } = await import('node:fs')
  mkdirSync(dir, { recursive: true })
  const routes = (process.env.ALMOSTAFA_SHOT_ROUTES ?? 'dashboard:/,inventory:/inventory,sales:/sales,tailoring:/tailoring,expenses:/expenses,reports:/reports,transactions:/transactions,backup:/backup,settings:/settings').split(',')
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
  for (const r of routes) {
    const [name, route, script] = r.split(':')
    await win!.webContents.executeJavaScript(`location.hash = '#${route}'`)
    await wait(2500)
    if (script) {
      await win!.webContents.executeJavaScript(decodeURIComponent(script)).catch(() => undefined)
      await wait(2000)
    }
    const img = await win!.webContents.capturePage()
    writeFileSync(join(dir, `${name}.png`), img.toPNG())
  }
  dirty = false
  app.quit()
}

const single = IS_WORKER || app.requestSingleInstanceLock()
if (IS_WORKER) {
  // background sync without a window (started at Windows sign-in); see worker.ts
  void app.whenReady().then(runSyncWorker)
} else if (!single) app.quit()
else {
  app.on('second-instance', () => {
    // the window may already be closed while the previous run is still finishing (sending / backup)
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore()
      win.focus()
      return
    }
    if (quitting) {
      void dialog.showMessageBox({
        type: 'info',
        title: 'السيستم لسه بيقفل',
        message: 'السيستم لسه بيخلص حفظ وإرسال العمليات قبل ما يقفل.',
        detail: 'استنى دقيقة وافتحه تاني.'
      })
      return
    }
    createWindow()
  })
  app.whenReady().then(() => {
    void connect()
    createWindow()
  })
}

/** Before closing: operations not yet in the cloud? Offer to wait a minute while they are sent. */
async function sendBeforeQuit(): Promise<void> {
  if (!services || !syncRecording || config.mode !== 'local') return
  try {
    let st = await sync.status()
    if (st.pending === 0) return
    const parent = win && !win.isDestroyed() ? win : null
    const opts: Electron.MessageBoxOptions = {
      type: 'warning',
      buttons: ['استنى لحد ما تتبعت', 'اقفل دلوقتي'],
      defaultId: 0,
      cancelId: 1,
      title: 'عمليات لسه ما وصلتش السحابة',
      message: `فيه ${st.pending} عمليات لسه ما وصلتش السحابة.`,
      detail: 'سيب الجهاز مفتوح دقيقة لحد ما تتبعت. لو قفلت دلوقتي مش هتضيع، وهتتبعت أول ما السيستم يفتح والنت شغال.'
    }
    const choice = parent ? await dialog.showMessageBox(parent, opts) : await dialog.showMessageBox(opts)
    if (choice.response !== 0) return
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline) {
      await sync.sendNow().catch(() => undefined)
      st = await sync.status()
      if (st.pending === 0) return
      await new Promise((r) => setTimeout(r, 3000))
    }
  } catch (e) {
    log('send before quit failed', (e as Error).message)
  }
}

/** Resolves after `ms` even if `p` never settles (a stuck network call must not keep the app alive). */
function atMost<T>(p: Promise<T>, ms: number, label: string): Promise<T | undefined> {
  return Promise.race([
    p,
    new Promise<undefined>((r) =>
      setTimeout(() => {
        log(`${label} took longer than ${ms / 1000}s, continuing`)
        r(undefined)
      }, ms)
    )
  ])
}

app.on('before-quit', (e) => {
  if (quitting || !services || config.mode !== 'local') return
  if (!dirty && !syncRecording) return
  e.preventDefault()
  quitting = true
  // whatever happens, the old process is gone within 3 minutes so the next start is clean
  setTimeout(() => {
    log('closing took too long, exiting')
    app.exit(0)
  }, 180_000).unref()
  atMost(sendBeforeQuit(), 90_000, 'sending before quit')
    .then(() => (dirty ? atMost(services!.backup.backup('AUTO'), 60_000, 'exit backup') : undefined))
    .catch((err) => log('exit backup failed', (err as Error).message))
    .finally(async () => {
      await atMost(sync.close().catch(() => undefined), 10_000, 'closing sync')
      await atMost(services?.db.close().catch(() => undefined) ?? Promise.resolve(), 10_000, 'closing database')
      app.exit(0)
    })
})

app.on('window-all-closed', () => app.quit())
