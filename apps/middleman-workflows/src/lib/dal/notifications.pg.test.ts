/**
 * The startup step that deletes notification channels created by role-User wallets
 * (deleteUserRoleChannels), against a real Postgres with the real middleman migration chain.
 * Needs a Postgres server: it only runs when MIGRATION_TEST_DATABASE_URL points at a local database
 * whose name contains "test"; `scripts/test-migrations.sh` starts one in Docker and runs this file.
 * CI has no Postgres and skips it.
 */
import path from 'node:path'
import { Pool } from 'pg'
import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import * as schema from '@igniter/db/middleman/schema'
import { notificationChannelsTable, usersTable } from '@igniter/db/middleman/schema'
import { NotificationChannelType, UserRole } from '@igniter/db/middleman/enums'
import Notifications from '@/lib/dal/notifications'

const serverUrl = process.env.MIGRATION_TEST_DATABASE_URL
const migrationsFolder = path.resolve(__dirname, '../../../../middleman/drizzle')
const describeWithDb = serverUrl ? describe : describe.skip

// Same safety rails as apps/middleman/src/db/migrations.test.ts: the test wipes schemas, so it only
// touches a LOCAL database whose name contains "test", checked on the URL and on the server.
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
const TEST_DATABASE = /test/i

function refuse(reason: string): never {
  throw new Error(
    `notifications.pg.test refuses to run: ${reason}. Point MIGRATION_TEST_DATABASE_URL at a ` +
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

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() } as unknown as ConstructorParameters<typeof Notifications>[1]

const OWNER = 'pokt1ownertest'
const USER = 'pokt1usertest'
// A previous owner: OWNER_IDENTITY moved away, its row still says Owner until it logs in again.
const FORMER_OWNER = 'pokt1formerownertest'

describeWithDb('Notifications DAL: deleteUserRoleChannels on real Postgres', () => {
  let pool: Pool
  let db: ReturnType<typeof drizzle<typeof schema>>
  let dal: Notifications
  const originalKey = process.env.NOTIFICATION_ENCRYPTION_KEY

  beforeAll(async () => {
    process.env.NOTIFICATION_ENCRYPTION_KEY = 'ab'.repeat(32)
    pool = new Pool({ connectionString: serverUrl })
    const { rows } = await pool.query<{ db: string }>('select current_database() as db')
    if (!TEST_DATABASE.test(rows[0]?.db ?? '')) refuse(`connected database "${rows[0]?.db}" does not contain "test"`)
    await pool.query('DROP SCHEMA IF EXISTS drizzle CASCADE')
    await pool.query('DROP SCHEMA IF EXISTS public CASCADE')
    await pool.query('CREATE SCHEMA public')
    db = drizzle(pool, { schema })
    await migrate(db, { migrationsFolder })
    await db.insert(usersTable).values([
      { identity: OWNER, role: UserRole.Owner },
      { identity: USER, role: UserRole.User },
      { identity: FORMER_OWNER, role: UserRole.Owner },
    ])
    dal = new Notifications({ db } as unknown as ConstructorParameters<typeof Notifications>[0], logger)
  })

  afterAll(async () => {
    await pool?.end()
    if (originalKey === undefined) delete process.env.NOTIFICATION_ENCRYPTION_KEY
    else process.env.NOTIFICATION_ENCRYPTION_KEY = originalKey
  })

  it('deletes only the channels of role-User wallets, and is idempotent', async () => {
    const channel = (createdBy: string, enabled = true) => ({
      name: `${createdBy}-channel`,
      type: NotificationChannelType.Discord,
      config: { webhookUrl: 'https://discord.com/api/webhooks/1/x' },
      enabled,
      createdBy,
      updatedBy: createdBy,
    })
    await db.insert(notificationChannelsTable).values([channel(OWNER), channel(FORMER_OWNER), channel(USER), channel(USER), channel(USER, false)])

    expect(await dal.deleteUserRoleChannels(OWNER)).toBe(3)
    expect(await dal.deleteUserRoleChannels(OWNER)).toBe(0)

    const enabled = await dal.loadEnabledChannelsForOwner(OWNER)
    expect(enabled).toHaveLength(1)
    expect(await dal.loadEnabledChannelsForOwner(USER)).toHaveLength(0)
    // A previous owner's channel is left as it is (dispatch skips it while it is not the owner).
    expect(await dal.loadEnabledChannelsForOwner(FORMER_OWNER)).toHaveLength(1)
    // The disabled role-User channel is gone too: only the owner's and the previous owner's remain.
    const left = await db.select().from(notificationChannelsTable)
    expect(left.map((c) => c.createdBy).sort()).toEqual([FORMER_OWNER, OWNER].sort())
  })
})
