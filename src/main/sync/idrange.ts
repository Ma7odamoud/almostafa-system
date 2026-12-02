/** Keeps the cloud's own new ids in the cloud range, so they never take an id the shop will use. */
import { CLOUD_ID_BASE, REPLICATED_TABLES } from '../db/schema'
import type { Queryable } from '../db/sqlserver'

/** Tables with an identity id (all replicated tables except settings). */
export const ID_TABLES = REPLICATED_TABLES.filter((t) => t !== 'settings')

/** Cloud database: move every identity that is still in the shop range up to the cloud range. */
export async function ensureCloudIdRange(q: Queryable): Promise<string[]> {
  const moved: string[] = []
  for (const t of ID_TABLES) {
    // last_value is NULL while no row was ever inserted: then the next id IS the reseed value, otherwise +1
    const r = await q.one<{ cur: number | null; used: number }>(
      `SELECT CONVERT(BIGINT, IDENT_CURRENT(@t)) AS cur,
              CASE WHEN EXISTS (SELECT 1 FROM sys.identity_columns WHERE object_id = OBJECT_ID(@t) AND last_value IS NOT NULL) THEN 1 ELSE 0 END AS used`,
      { t: `dbo.${t}` }
    )
    if (r?.cur == null || r.cur >= CLOUD_ID_BASE - 1) continue
    // the first cloud row gets exactly CLOUD_ID_BASE (shown as SH-000001)
    await q.exec(`DBCC CHECKIDENT ('dbo.${t}', RESEED, ${r.used ? CLOUD_ID_BASE - 1 : CLOUD_ID_BASE}) WITH NO_INFOMSGS`)
    moved.push(t)
  }
  return moved
}

/**
 * Shop database: rows that came from the cloud (2c) push the shop's identity into the cloud range;
 * this brings it back to the shop's own highest id.
 */
export async function restoreShopIdRange(q: Queryable): Promise<void> {
  for (const t of ID_TABLES) {
    const r = await q.one<{ cur: number | null; mx: number | null }>(
      `SELECT CONVERT(BIGINT, IDENT_CURRENT(@t)) AS cur, (SELECT MAX(id) FROM dbo.${t} WHERE id < ${CLOUD_ID_BASE}) AS mx`,
      { t: `dbo.${t}` }
    )
    if (r?.cur == null || r.cur < CLOUD_ID_BASE) continue
    await q.exec(`DBCC CHECKIDENT ('dbo.${t}', RESEED, ${r.mx ?? 0}) WITH NO_INFOMSGS`)
  }
}
