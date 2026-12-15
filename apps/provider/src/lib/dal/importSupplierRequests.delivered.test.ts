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

describe('import supplier deliveredTo guard', () => {
  it('findSuppliersByOwner only returns suppliers not delivered to anyone', async () => {
    await findSuppliersByOwner('pokt1owner')
    const { sql } = new PgDialect().sqlToQuery(findWhere!)
    expect(sql).toMatch(/"keys"\."delegator_identity" is null/)
  })

  it('assignSuppliersToDelegate never overwrites an existing assignment', async () => {
    // pokt1delivered is already delivered to another delegator. Even when
    // it is inside the agreed list passed to assign, the UPDATE must skip
    // it via the deliveredTo IS NULL condition.
    await assignSuppliersToDelegate(['pokt1open', 'pokt1delivered'], 'delegator-a', 5, 'pokt1delegator')
    const { sql, params } = new PgDialect().sqlToQuery(assignWhere!)
    expect(sql).toMatch(/"keys"\."delegator_identity" is null/)
    expect(params).toEqual(expect.arrayContaining(['pokt1open', 'pokt1delivered']))
  })
})
