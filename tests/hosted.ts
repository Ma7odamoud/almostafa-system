/** A second database with a login that owns only that database, like the hosting control panel makes. */
import { withMaster, type DbConfig, type Queryable } from '../src/main/db/sqlserver'
import { REPLICATED_TABLES } from '../src/main/db/schema'
import { TEST_CFG } from './helpers'

export async function dropDb(name: string): Promise<void> {
  await withMaster(TEST_CFG, (q) =>
    q.exec(
      `IF DB_ID(@db) IS NOT NULL
       BEGIN
         DECLARE @s NVARCHAR(MAX) = N'ALTER DATABASE ' + QUOTENAME(@db) + N' SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ' + QUOTENAME(@db);
         EXEC(@s);
       END`,
      { db: name }
    )
  )
}

export function hostedConfig(database: string, user: string): DbConfig {
  return {
    server: TEST_CFG.server,
    database,
    hosted: true,
    trustServerCertificate: true, // the test server has a self-signed certificate
    auth: { user, password: 'Ho;st}Pw_' + Math.random().toString(36).slice(2, 10) }
  }
}

export async function makeHostedDb(cfg: DbConfig): Promise<void> {
  await dropDb(cfg.database)
  await withMaster(TEST_CFG, async (q) => {
    await q.exec(`IF SUSER_ID(@u) IS NOT NULL EXEC('DROP LOGIN ' + @u)`, { u: cfg.auth!.user })
    await q.exec(`EXEC('CREATE DATABASE ' + @db)`, { db: cfg.database })
    await q.exec(
      `DECLARE @s NVARCHAR(MAX) = N'CREATE LOGIN ' + QUOTENAME(@u) + N' WITH PASSWORD = ' + QUOTENAME(@p, '''') + N', CHECK_POLICY = OFF;
         USE ' + QUOTENAME(@db) + N'; CREATE USER ' + QUOTENAME(@u) + N' FOR LOGIN ' + QUOTENAME(@u) + N'; ALTER ROLE db_owner ADD MEMBER ' + QUOTENAME(@u) + N';';
       EXEC(@s);`,
      { u: cfg.auth!.user, p: cfg.auth!.password, db: cfg.database }
    )
  })
}

/** Every column of every business table, row by row, except the row version (which is per database). */
export async function snapshot(db: Queryable): Promise<Record<string, unknown[]>> {
  const out: Record<string, unknown[]> = {}
  for (const t of REPLICATED_TABLES) {
    const cols = await db.query<{ name: string; type: string }>(
      `SELECT c.name, ty.name AS type FROM sys.columns c JOIN sys.types ty ON ty.user_type_id = c.user_type_id
        WHERE c.object_id = OBJECT_ID(@t) AND c.name <> 'row_ver' ORDER BY c.column_id`,
      { t: `dbo.${t}` }
    )
    const list = cols
      .map((c) => (/date|time/.test(c.type) ? `CONVERT(VARCHAR(23), [${c.name}], 121) AS [${c.name}]` : c.type === 'uniqueidentifier' ? `CONVERT(VARCHAR(36), [${c.name}]) AS [${c.name}]` : `[${c.name}]`))
      .join(', ')
    out[t] = await db.query(`SELECT ${list} FROM dbo.${t} ORDER BY ${t === 'settings' ? 'k' : 'id'}`)
  }
  return out
}

