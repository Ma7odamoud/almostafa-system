/** Shop computer: the switch that turns operation recording on, kept in the shop database itself. */
import type { Database, Queryable } from '../db/sqlserver'

const RECORDING_KEY = 'recording'

export async function isRecording(db: Queryable): Promise<boolean> {
  const r = await db.one<{ v: string | null }>('SELECT v FROM dbo.sync_state WHERE k = @k', { k: RECORDING_KEY })
  return r?.v === '1'
}

export async function setRecording(db: Database, on: boolean): Promise<void> {
  await db.exec(
    `MERGE dbo.sync_state AS t USING (SELECT @k AS k) AS s ON t.k = s.k
     WHEN MATCHED THEN UPDATE SET v = @v, updated_at = SYSDATETIME()
     WHEN NOT MATCHED THEN INSERT (k, v) VALUES (@k, @v);`,
    { k: RECORDING_KEY, v: on ? '1' : '0' }
  )
}

export interface QueueCounts {
  pending: number
  conflict: number
  sent: number
}

export async function queueCounts(db: Queryable): Promise<QueueCounts> {
  const r = await db.one<QueueCounts>(
    `SELECT ISNULL(SUM(CASE WHEN state='PENDING' THEN 1 ELSE 0 END), 0) AS pending,
            ISNULL(SUM(CASE WHEN state='CONFLICT' THEN 1 ELSE 0 END), 0) AS conflict,
            ISNULL(SUM(CASE WHEN state='SENT' THEN 1 ELSE 0 END), 0) AS sent
       FROM dbo.sync_op_queue`
  )
  return r ?? { pending: 0, conflict: 0, sent: 0 }
}

/** Cloud database: has the shop computer started sending its operations here? */
export async function shopIsSyncing(cloud: Queryable): Promise<boolean> {
  const r = await cloud.one<{ n: number }>(`SELECT COUNT(*) AS n FROM dbo.sync_devices WHERE device = 'SHOP' AND last_seen_at IS NOT NULL`)
  return (r?.n ?? 0) > 0
}
