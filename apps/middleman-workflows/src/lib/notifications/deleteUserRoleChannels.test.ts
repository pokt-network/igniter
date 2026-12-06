import { deleteUserRoleChannels } from './deleteUserRoleChannels'
import type DAL from '@/lib/dal/DAL'

const OWNER = 'pokt1' + 'o'.repeat(38)

function makeDal(result: number | Error) {
  const dalDelete = jest.fn()
  if (result instanceof Error) dalDelete.mockRejectedValue(result)
  else dalDelete.mockResolvedValue(result)
  return { dal: { notifications: { deleteUserRoleChannels: dalDelete } } as unknown as DAL, dalDelete }
}

const logger = { info: jest.fn(), warn: jest.fn(), error: jest.fn() }

beforeEach(() => jest.clearAllMocks())

describe('deleteUserRoleChannels', () => {
  it('deletes the role-User channels and logs the count at info', async () => {
    const { dal, dalDelete } = makeDal(3)
    await deleteUserRoleChannels(dal, logger, { OWNER_IDENTITY: OWNER })
    expect(dalDelete).toHaveBeenCalledWith(OWNER)
    expect(logger.info).toHaveBeenCalledWith(expect.any(String), { deleted: 3 })
  })

  it('deletes nothing when OWNER_IDENTITY is unset', async () => {
    const { dal, dalDelete } = makeDal(0)
    await deleteUserRoleChannels(dal, logger, {})
    expect(dalDelete).not.toHaveBeenCalled()
    expect(logger.warn).toHaveBeenCalledTimes(1)
  })

  it('throws on an OWNER_IDENTITY that is not a POKT address, before touching the data', async () => {
    const { dal, dalDelete } = makeDal(0)
    await expect(deleteUserRoleChannels(dal, logger, { OWNER_IDENTITY: 'CHANGE_THIS' })).rejects.toThrow()
    expect(dalDelete).not.toHaveBeenCalled()
  })

  it('does not throw when the delete fails', async () => {
    const { dal } = makeDal(new Error('db down'))
    await expect(deleteUserRoleChannels(dal, logger, { OWNER_IDENTITY: OWNER })).resolves.toBeUndefined()
    expect(logger.error).toHaveBeenCalled()
  })
})
