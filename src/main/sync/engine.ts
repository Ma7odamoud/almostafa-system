/**
 * Shop computer: starts the sync and sends the queue to the cloud.
 * Sending is safe to repeat at any time (each operation is applied once), so it simply runs after every
 * change and every half minute while something is waiting, and backs off while the internet is down.
 */
import { CloudDatabase } from '../cloud/clouddb'
import { AppError, type DbConfig } from '../db/sqlserver'
import { createServices, type Services } from '../services'
import { cloudMark, pullChanges, setPullMark, type PullResult } from './pull'
import { markInboxDone, processInbox, shopRecorder, type InboxResult } from './inbox'
import { pushQueue, type PushResult } from './push'
import { isRecording, setRecording, type QueueCounts } from './queue'

export interface SyncResult extends PushResult {
  /** What came back from the cloud (null when it was not asked this time). */
  pulled: PullResult | null
  /** Orders and customers recorded from the customers app in this pass. */
  inbox?: InboxResult | null
}

export interface SyncStatus extends QueueCounts {
  recording: boolean
  lastSentAt: string | null
  lastPulledAt: string | null
  lastDataChangeAt: string | null
  lastAttemptAt: string | null
  lastError: string | null
  sending: boolean
}

export class SyncEngine {
  private cloud: Services | null = null
  private sending: Promise<SyncResult> | null = null
  private lastPulledAt: string | null = null
  private lastDataChangeAt: string | null = null
  private again = false
  private lastAttemptAt: string | null = null
  private lastError: string | null = null
  private failures = 0
  private nextTryAt = 0

  constructor(
    private readonly shop: () => Services | null,
    private readonly cloudCfg: () => DbConfig | null,
    private readonly appVersion: string | null,
    private readonly onDataChanged?: () => void
  ) {}

  async status(): Promise<SyncStatus> {
    const s = this.shop()
    if (!s) throw new AppError('قاعدة البيانات غير متصلة')
    const r = await s.db.one<{ pending: number; conflict: number; sent: number; at: string | null; rec: string | null }>(
      `SELECT ISNULL(SUM(CASE WHEN state='PENDING' THEN 1 ELSE 0 END), 0) AS pending,
              ISNULL(SUM(CASE WHEN state='CONFLICT' THEN 1 ELSE 0 END), 0) AS conflict,
              ISNULL(SUM(CASE WHEN state='SENT' THEN 1 ELSE 0 END), 0) AS sent,
              CONVERT(VARCHAR(19), MAX(CASE WHEN state='SENT' THEN sent_at END), 120) AS at,
              (SELECT TOP 1 v FROM dbo.sync_state WHERE k = 'recording') AS rec
         FROM dbo.sync_op_queue`
    )
    return {
      pending: r?.pending ?? 0,
      conflict: r?.conflict ?? 0,
      sent: r?.sent ?? 0,
      recording: r?.rec === '1',
      lastSentAt: r?.at ?? null,
      lastPulledAt: this.lastPulledAt,
      lastDataChangeAt: this.lastDataChangeAt,
      lastAttemptAt: this.lastAttemptAt,
      lastError: this.lastError,
      sending: !!this.sending
    }
  }

  async openCloud(): Promise<Services> {
    if (this.cloud) return this.cloud
    const cfg = this.cloudCfg()
    if (!cfg) throw new AppError('اكتب بيانات الاتصال بالسحابة واحفظها الأول')
    // opening also brings the cloud's tables up to this program's version (updates go to the cloud first)
    this.cloud = await createServices(cfg, () => ({ dir: '', keepAuto: 0, mirrorDir: null }))
    return this.cloud
  }

  private async dropCloud(): Promise<void> {
    const c = this.cloud
    this.cloud = null
    await c?.db.close().catch(() => undefined)
  }

  /**
   * Starts the sync on the shop computer. The cloud must already be an exact copy of the shop (upload,
   * then compare). From now on every change is also queued for the cloud.
   */
  async start(localName: string): Promise<SyncStatus> {
    const s = this.shop()
    if (!s) throw new AppError('قاعدة البيانات غير متصلة')
    if (await isRecording(s.db)) return this.status()
    const cfg = this.cloudCfg()
    if (!cfg) throw new AppError('اكتب بيانات الاتصال بالسحابة واحفظها الأول')
    const cloud = await CloudDatabase.open(cfg)
    try {
      const preview = await cloud.preview(s.db, localName)
      if (preview.blockedReason) throw new AppError(preview.blockedReason)
      const mark = await cloudMark(cloud.db)
      const cmp = await cloud.compareWith(s.db)
      if (!cmp.equal) {
        const diff = cmp.tables.filter((t) => !t.equal).map((t) => t.table)
        throw new AppError(`السحابة مش نسخة مطابقة من المحل (${diff.join('، ')}). ارفع نسخة كاملة من المحل الأول، وبعدين ابدأ المزامنة.`)
      }
      // everything in the cloud up to this mark is already in the shop
      await setPullMark(s.db, mark)
    } finally {
      await cloud.close().catch(() => undefined)
    }
    await this.resetQueue()
    await setRecording(s.db, true)
    return this.status()
  }

  /**
   * After a full upload: the cloud already has everything the queue held, and everything in the cloud is
   * in the shop. Both start again from here.
   */
  async afterUpload(): Promise<void> {
    const s = this.shop()
    if (!s) return
    const cloud = await this.openCloud()
    await setPullMark(s.db, await cloudMark(cloud.db))
    await this.resetQueue()
  }

  async resetQueue(): Promise<void> {
    const s = this.shop()
    if (!s) return
    await s.db.exec(`DELETE FROM dbo.sync_op_queue`)
    this.lastError = null
    this.failures = 0
    this.nextTryAt = 0
  }

  /** Send now (the "send now" button). Runs one pass; a call during a pass waits for it and runs once more. */
  async sendNow(): Promise<SyncResult> {
    if (this.sending) {
      this.again = true
      return this.sending
    }
    this.sending = this.pass().finally(() => {
      this.sending = null
    })
    const r = await this.sending
    if (this.again) {
      this.again = false
      return this.sendNow()
    }
    return r
  }

  /** Background nudge: after a change, and on a timer. Never shows an error; it is kept for the status. */
  kick(): void {
    if (Date.now() < this.nextTryAt) return
    void this.sendNow().catch(() => undefined)
  }

  private async pass(): Promise<SyncResult> {
    const s = this.shop()
    if (!s) throw new AppError('قاعدة البيانات غير متصلة')
    if (!(await isRecording(s.db))) throw new AppError('المزامنة لسه ما بدأتش على الجهاز ده')
    this.lastAttemptAt = new Date().toISOString()
    try {
      const cloud = await this.openCloud()
      // what the customers app sent is recorded here first (as shop operations), then goes up with the rest;
      // mark inbox rows DONE only after pushQueue lands them in the cloud so mobile never reads stale cloud rows
      const inbox = await processInbox(s, cloud.db, shopRecorder(s, this.appVersion), { deferDone: true })
      const r = await pushQueue(s, cloud, { appVersion: this.appVersion })
      this.lastError = r.stoppedReason
      if (r.stoppedReason) {
        await this.failed()
        return { ...r, pulled: null, inbox }
      }
      if (inbox.pendingDone?.length) {
        await markInboxDone(cloud.db, inbox.pendingDone, s.db)
      }
      // the shop's own changes went first; now what changed in the cloud comes back
      const pulled = await pullChanges(s, cloud)
      if (!pulled.waitingForQueue) this.lastPulledAt = new Date().toISOString()
      if ((inbox?.done ?? 0) > 0 || pulled.rows > 0 || pulled.deleted > 0) {
        this.lastDataChangeAt = new Date().toISOString()
        this.onDataChanged?.()
      }
      this.failures = 0
      return { ...r, pulled, inbox }
    } catch (e) {
      this.lastError = (e as Error).message
      await this.failed()
      throw e
    }
  }

  /** Waits longer after each failure (2s, 4s, 8s… up to a minute), and reconnects next time. */
  private async failed(): Promise<void> {
    this.failures++
    this.nextTryAt = Date.now() + Math.min(60_000, 2000 * 2 ** Math.min(this.failures - 1, 5))
    await this.dropCloud()
  }

  /** How long to wait before the next try (longer after each failure). */
  retryInMs(): number {
    return Math.max(0, this.nextTryAt - Date.now()) || 15_000
  }

  async close(): Promise<void> {
    await this.sending?.catch(() => undefined)
    await this.dropCloud()
  }
}
