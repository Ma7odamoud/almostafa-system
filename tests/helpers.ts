import { createServices, type Services } from '../src/main/services'
import { withMaster, type DbConfig } from '../src/main/db/sqlserver'

/** SQL login for running the tests against a SQL Server without Windows authentication (e.g. in a container). */
export const TEST_AUTH: DbConfig['auth'] = process.env.ALMOSTAFA_SQL_USER
  ? { user: process.env.ALMOSTAFA_SQL_USER, password: process.env.ALMOSTAFA_SQL_PASSWORD ?? '' }
  : undefined

export const TEST_CFG: DbConfig = {
  server: process.env.ALMOSTAFA_SQL_SERVER ?? '.\\SQL2025',
  database: 'AlmostafaStore_Test',
  auth: TEST_AUTH
}

export const TEST_BACKUP_DIR = 'C:\\ProgramData\\AlmostafaSystem\\TestBackups'

export async function dropTestDb(): Promise<void> {
  await withMaster(TEST_CFG, async (m) => {
    await m.exec(
      `IF DB_ID(@db) IS NOT NULL
       BEGIN
         DECLARE @s NVARCHAR(MAX) = N'ALTER DATABASE ' + QUOTENAME(@db) + N' SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE ' + QUOTENAME(@db);
         EXEC(@s);
       END`,
      { db: TEST_CFG.database }
    )
  })
}

export async function openServices(): Promise<Services> {
  return createServices(TEST_CFG, () => ({ dir: TEST_BACKUP_DIR, keepAuto: 5, mirrorDir: null }))
}

/** EGP → piasters, meters → cm (test readability) */
export const egp = (n: number): number => Math.round(n * 100)
export const m = (n: number): number => Math.round(n * 100)
