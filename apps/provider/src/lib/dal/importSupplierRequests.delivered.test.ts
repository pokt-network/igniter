jest.mock('server-only', () => ({}))

import { PgDialect } from 'drizzle-orm/pg-core'
import type { SQL } from 'drizzle-orm'

// Capture the WHERE clauses the DAL builds and render them, so the
// deliveredTo guard is checked in SQL, not just in mocks.
let findWhere: SQL | undefined
let assignWhere: SQL | undefined
jest.mock('@/db', () => ({
  getDbClient: () => ({
    db: {
      query: {
        keysTable: {
          findMany: async (args: { where: SQL }) => {
            findWhere = args.where
            return []
          },
        },
      },
      update: () => ({
        set: () => ({
          where: (where: SQL) => {
            assignWhere = where
            return { returning: async () => [] }
          },
        }),
      }),
    },
  }),
}))

import { assignSuppliersToDelegate, findSuppliersByOwner } from './importSupplierRequests'

// The guard must let through suppliers delivered to nobody (null) and
// suppliers already delivered to the calling delegator (retry after a lost
// import response), and nothing else. A supplier delivered to another
// delegator matches neither branch.
const GUARD = /\(\s*"keys"\."delegator_identity" is null or "keys"\."delegator_identity" = \$\d+\s*\)/

describe('import supplier deliveredTo guard', () => {
  it('findSuppliersByOwner returns undelivered and same-delegator suppliers only', async () => {
    await findSuppliersByOwner('pokt1owner', 'delegator-a')
    const { sql, params } = new PgDialect().sqlToQuery(findWhere!)
    expect(sql).toMatch(GUARD)
    expect(params).toEqual(expect.arrayContaining(['pokt1owner', 'delegator-a']))
    expect(params).not.toContain('delegator-b')
  })

  it('assignSuppliersToDelegate re-assigns same-delegator, never another delegator', async () => {
    // pokt1same is already delivered to delegator-a (retry), pokt1other is
    // delivered to delegator-b. Both are in the agreed list. The UPDATE
    // guard matches pokt1same via the equality branch and cannot match
    // pokt1other, whose deliveredTo is neither null nor delegator-a.
    await assignSuppliersToDelegate(['pokt1same', 'pokt1other'], 'delegator-a', 5, 'pokt1delegator')
    const { sql, params } = new PgDialect().sqlToQuery(assignWhere!)
    expect(sql).toMatch(GUARD)
    expect(params).toEqual(expect.arrayContaining(['pokt1same', 'pokt1other', 'delegator-a']))
    expect(params).not.toContain('delegator-b')
  })
})
