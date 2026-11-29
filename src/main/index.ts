import { join } from 'node:path'
import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { today } from '@shared/dates'
import type { AppStatus } from '@shared/types'
import { detectServer, loadConfig, saveConfig, type AppConfig } from './config'
import { collectReport, exportExcel, exportPdf, type ReportExportInput } from './exporter'
import { SCHEMA_VERSION } from './db/schema'
import { createServices, type Services } from './services'
import { CloudBackupService } from './cloud/service'
import { invoiceHtml, printHtml } from './printing'
import { resetAllData } from './reset'

let services: Services | null = null
let connectError: string | null = null
let config: AppConfig = loadConfig()
let win: BrowserWindow | null = null
let dirty = false
let lastAutoBackup = 0
let quitting = false

const log = (...a: unknown[]) => console.log('[almostafa]', ...a)

async function connect(): Promise<void> {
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
    services = await createServices(config, () => ({ dir: config.backupDir, mirrorDir: config.mirrorDir, keepAuto: config.keepAuto }))
    connectError = null
    log('connected', config.server, config.database)
    void startupBackup()
  } catch (e) {
    connectError = (e as Error).message
    services = null
    log('connect failed', connectError)
  }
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
    if (!services || !dirty) return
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
      },
      () => config.backupDir,
      () => config.database
    )
  return cloud
}

async function dailyCloud(): Promise<void> {
  if (!services) return
  try {
    if (await getCloud().maybeDaily()) log('daily cloud backup uploaded')
  } catch (e) {
    log('daily cloud backup failed', (e as Error).message)
  }
}
setInterval(() => void dailyCloud(), 60 * 60_000)

async function status(): Promise<AppStatus> {
  let lastBackup: string | null = null
  try {
    lastBackup = services ? await services.backup.lastBackupAt() : null
  } catch {
    /* ignore */
  }
  return {
    connected: !!services,
    error: connectError,
    server: config.server,
    database: config.database,
    schemaVersion: services ? SCHEMA_VERSION : null,
    lastBackup,
    backupDir: config.backupDir,
    mirrorDir: config.mirrorDir,
    shopName: services?.settings.get('shop_name') ?? 'المصطفى',
    weekStart: services?.settings.weekStart() ?? 6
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
  // settings
  'settings.get': async () => need().settings.all(),
  'settings.set': (a: Record<string, string>) => need().settings.set(a),
  // inventory
  'fabrics.list': (a) => need().inventory.list(a ?? {}),
  'fabrics.get': (id: number) => need().inventory.get(id),
  'fabrics.create': (a) => need().inventory.create(a),
  'fabrics.update': (a) => need().inventory.update(a),
  'fabrics.remove': (id: number) => need().inventory.remove(id),
  'fabrics.archive': (a: { id: number; archived: boolean }) => need().inventory.setArchived(a.id, a.archived),
  'fabrics.adjust': (a) => need().inventory.adjust(a),
  'fabrics.movements': (a: { fabricId: number | null; filter: unknown }) => need().inventory.movements(a.fabricId, (a.filter ?? {}) as never),
  'types.list': () => need().inventory.types(),
  'types.save': (a) => need().inventory.saveType(a),
  'types.remove': (id: number) => need().inventory.deleteType(id),
  'suppliers.list': (all?: boolean) => need().inventory.suppliers(!!all),
  'suppliers.save': (a) => need().inventory.saveSupplier(a),
  'suppliers.archive': (a: { id: number; archived: boolean }) => need().inventory.archiveSupplier(a.id, a.archived),
  'customers.list': (search?: string) => need().inventory.customers(search),
  'customers.save': (a) => need().inventory.saveCustomer(a),
  // purchases
  'purchases.create': (a) => need().purchases.create(a),
  'purchases.reverse': (a) => need().purchases.reverse(a),
  'purchases.get': (id: number) => need().purchases.get(id),
  'purchases.list': (a) => need().purchases.list(a ?? {}),
  // sales
  'sales.create': (a) => need().sales.create(a),
  'sales.reverse': (a) => need().sales.reverse(a),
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
  'tailoring.save': (a) => need().tailoring.save(a),
  'tailoring.status': (a) => need().tailoring.setStatus(a),
  'tailoring.cancel': (a) => need().tailoring.cancel(a),
  'tailoring.adjust': (a) => need().tailoring.adjust(a),
  'tailoring.payment': (a) => need().tailoring.addPayment(a),
  'tailoring.get': (id: number) => need().tailoring.get(id),
  'tailoring.list': (a) => need().tailoring.list(a ?? {}),
  // expenses
  'expenses.create': (a) => need().expenses.create(a),
  'expenses.reverse': (a) => need().expenses.reverse(a),
  'expenses.list': (a) => need().expenses.list(a ?? {}),
  'expenses.totals': (a) => need().expenses.totals(a),
  'categories.list': (all?: boolean) => need().expenses.categories(!!all),
  'categories.save': (a) => need().expenses.saveCategory(a),
  'categories.archive': (a: { id: number; archived: boolean }) => need().expenses.archiveCategory(a.id, a.archived),
  // reports
  'reports.summary': (a) => need().reports.summary(a),
  'reports.series': (a) => need().reports.series(a),
  'reports.fabrics': (a) => need().reports.fabricPerformance(a),
  'reports.categories': (a) => need().reports.expensesByCategory(a),
  'reports.tailoring': (a) => need().reports.tailoringPerformance(a),
  'reports.inventory': () => need().reports.inventory(),
  'reports.compare': (a: { a: { from: string; to: string }; b: { from: string; to: string } }) => need().reports.compare(a.a, a.b),
  'reports.transactions': (a) => need().reports.transactions(a ?? {}),
  'dashboard.get': async () => {
    const s = need()
    const t = today()
    const from30 = new Date()
    from30.setDate(from30.getDate() - 29)
    const f30 = from30.toISOString().slice(0, 10)
    const month = { from: `${t.slice(0, 7)}-01`, to: t }
    const [todaySum, monthSum, inventory, last30, lowStock, dueOrders, open, recent] = await Promise.all([
      s.reports.summary({ from: t, to: t }),
      s.reports.summary(month),
      s.reports.inventory(),
      s.reports.series({ from: f30 > t ? t : f30, to: t, bucket: 'day' }),
      s.inventory.list({ lowStockOnly: true }),
      s.tailoring.due(3),
      s.tailoring.list({ status: 'OPEN', pageSize: 5 }),
      s.reports.transactions({ page: 1, pageSize: 8 })
    ])
    return { today: todaySum, month: monthSum, inventory, last30, lowStock, dueOrders, openOrdersCount: open.total, recent: recent.rows }
  },
  // export
  'export.report': async (a: ReportExportInput & { format: 'xlsx' | 'pdf' }) => {
    const path = await saveDialog(`تقرير ${a.from} إلى ${a.to}.${a.format}`, a.format)
    if (!path) return null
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
    return res
  },
  'backup.setDirs': async (a: { mirrorDir: string | null; autoBackupHours?: number; keepAuto?: number }) => {
    config = { ...config, mirrorDir: a.mirrorDir || null, autoBackupHours: a.autoBackupHours ?? config.autoBackupHours, keepAuto: a.keepAuto ?? config.keepAuto }
    saveConfig(config)
    return status()
  },
  'backup.openFolder': async () => shell.openPath(config.backupDir),
  'health.check': (deep?: boolean) => need().health.check(!!deep),
  'system.reset': async (a: { keepCatalog: boolean; confirm: string }) => {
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

const READ_ONLY = /^cloud\.|\.(list|get|status|summary|series|fabrics|categories|tailoring|inventory|compare|transactions|movements|totals|check|print|openPath|openFolder|chooseFolder)$|^dashboard\.|^export\.|^backup\.(create|list)/

ipcMain.handle('api', async (_e, method: string, arg: unknown) => {
  const h = handlers[method]
  if (!h) return { ok: false, error: `Unknown method ${method}` }
  try {
    const data = await h(arg)
    if (!READ_ONLY.test(method)) dirty = true
    return { ok: true, data }
  } catch (e) {
    const err = e as Error & { issues?: { message: string }[] }
    const message = err.issues?.length ? err.issues.map((i) => i.message).join('، ') : err.message
    if (err.name !== 'AppError' && !err.issues) log(method, 'failed:', err.stack ?? err.message)
    return { ok: false, error: message }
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
  win.once('ready-to-show', () => {
    if (process.env.ALMOSTAFA_SHOTS) {
      win!.show()
      void captureScreens(process.env.ALMOSTAFA_SHOTS)
      return
    }
    win!.maximize()
    win!.show()
  })
  win.webContents.setWindowOpenHandler(({ url }) => {
    // only the Google Cloud Console / Drive help links are opened, and in the user's own browser
    if (/^https:\/\/(console\.cloud\.google\.com|drive\.google\.com)\//.test(url)) void shell.openExternal(url)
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

const single = app.requestSingleInstanceLock()
if (!single) app.quit()
else {
  app.on('second-instance', () => {
    if (win) {
      if (win.isMinimized()) win.restore()
      win.focus()
    }
  })
  app.whenReady().then(async () => {
    await connect()
    createWindow()
  })
}

app.on('before-quit', (e) => {
  if (quitting || !services || !dirty) return
  e.preventDefault()
  quitting = true
  services.backup
    .backup('AUTO')
    .catch((err) => log('exit backup failed', (err as Error).message))
    .finally(async () => {
      await services?.db.close().catch(() => undefined)
      app.quit()
    })
})

app.on('window-all-closed', () => app.quit())
