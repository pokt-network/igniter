/**
 * The import attempt lookup the provider-rpc route relies on (create / listOwn / setNonce) against a
 * real Postgres with the real middleman migration chain: a user sees only their own attempts for an
 * (owner address, provider) pair, newest first. Needs a Postgres server: it only
 * runs when MIGRATION_TEST_DATABASE_URL points at a local database whose name contains "test";
 * `scripts/test-migrations.sh` starts one in Docker and runs this file. CI has no Postgres and skips it.
 */
import path from 'node:path'
import { Pool } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import * as schema from '@igniter/db/middleman/schema'
import { importSupplierAttemptsTable, usersTable } from '@igniter/db/middleman/schema'
import { ImportAttemptStatus, UserRole } from '@igniter/db/middleman/enums'

jest.mock('server-only', () => ({}))

const serverUrl = process.env.MIGRATION_TEST_DATABASE_URL
const migrationsFolder = path.resolve(__dirname, '../../../drizzle')
const describeWithDb = serverUrl ? describe : describe.skip

// Same safety rails as src/db/migrations.test.ts: the test wipes schemas, so it only touches a
// LOCAL database whose name contains "test", checked on the URL and on the server.
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
const TEST_DATABASE = /test/i

function refuse(reason: string): never {
  throw new Error(
    `importSupplierAttempts.pg.test refuses to run: ${reason}. Point MIGRATION_TEST_DATABASE_URL at a ` +
      `local database whose name contains "test" (scripts/test-migrations.sh creates one).`,
  )
}

if (serverUrl) {
  const url = new URL(serverUrl)
  const database = decodeURIComponent(url.pathname.replace(/^\//, ''))
  if (!LOCAL_HOSTS.has(url.hostname)) refuse(`host ${url.hostname} is not local`)
  if (!TEST_DATABASE.test(database)) refuse(`database "${database || '(none)'}" does not contain "test"`)
}

jest.setTimeout(60_000)

let db: ReturnType<typeof drizzle<typeof schema>>
jest.mock('@/db', () => ({ getDb: () => db }))

import { create, listOwn, setNonce } from './importSupplierAttempts'

const OWNER = 'pokt1owneraddress'
const PROVIDER = 'pokt1provider'
const attempt = (userIdentity: string, ownerAddress = OWNER, providerIdentity = PROVIDER) => ({
  userIdentity,
  ownerAddress,
  providerIdentity,
  status: ImportAttemptStatus.Initiated,
})

describeWithDb('import attempt lookup on real Postgres', () => {
  let pool: Pool

  beforeAll(async () => {
    pool = new Pool({ connectionString: serverUrl })
    const { rows } = await pool.query<{ db: string }>('select current_database() as db')
    if (!TEST_DATABASE.test(rows[0]?.db ?? '')) refuse(`connected database "${rows[0]?.db}" does not contain "test"`)
    await pool.query('DROP SCHEMA IF EXISTS drizzle CASCADE')
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE')
    await pool.query('CREATE SCHEMA public')
    db = drizzle(pool, { schema })
    await migrate(db, { migrationsFolder })
    await db.insert(usersTable).values([
      { identity: 'pokt1usera', role: UserRole.User },
      { identity: 'pokt1userb', role: UserRole.User },
    ])
  })

  afterAll(async () => {
    await pool?.end()
  })

  beforeEach(async () => {
    await db.delete(importSupplierAttemptsTable)
  })

  it("lists only the user's own attempts for the pair, newest first", async () => {
    const first = await create(attempt('pokt1usera'))
    await create(attempt('pokt1userb'))
    await create(attempt('pokt1usera', 'pokt1otherowner'))
    await create(attempt('pokt1usera', OWNER, 'pokt1otherprovider'))
    const second = await create(attempt('pokt1usera'))
    expect(first.nonce).toBeNull()
    expect((await listOwn('pokt1usera', OWNER, PROVIDER)).map((a) => a.id)).toEqual([second.id, first.id])
  })

  it("does not let another user's attempts for the same pair affect a user's import", async () => {
    await create(attempt('pokt1userb'))
    const own = await create(attempt('pokt1usera'))
    await create(attempt('pokt1userb'))
    expect((await listOwn('pokt1usera', OWNER, PROVIDER)).map((a) => a.id)).toEqual([own.id])
  })

  it('records the provider nonce on the attempt', async () => {
    const a = await create(attempt('pokt1usera'))
    await setNonce(a.id, 'nonce-1')
    expect((await listOwn('pokt1usera', OWNER, PROVIDER))[0]?.nonce).toBe('nonce-1')
  })
})
