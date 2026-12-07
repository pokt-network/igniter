// ---------------------------------------------------------------------------
// Mocks – must be declared before importing the workflow under test
// ---------------------------------------------------------------------------

const activityMocks = {
  listPendingSubmittedAttempts: jest.fn(),
  checkProviderImportStatus: jest.fn(),
  saveImportedSuppliers: jest.fn(),
  markAttemptCompleted: jest.fn(),
  markAttemptFailed: jest.fn(),
}

const patchedMock = jest.fn()

jest.mock('@temporalio/workflow', () => ({
  proxyActivities: () => activityMocks,
  patched: (id: string) => patchedMock(id),
  log: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}))

import { ImportSupplierRecovery } from './ImportSupplierRecovery'

const NOW = Date.parse('2026-06-01T12:00:00Z')
const HOUR = 60 * 60 * 1000

// Activity results reach the workflow as JSON, so dates are ISO strings here.
const attempt = (overrides: Record<string, unknown> = {}) => ({
  id: 7,
  userIdentity: 'pokt1caller',
  ownerAddress: 'pokt1owner',
  providerIdentity: 'pokt1provider',
  nonce: 'nonce-1',
  status: 'submitted',
  createdAt: new Date(NOW - 2 * HOUR).toISOString(),
  submittedAt: new Date(NOW - HOUR).toISOString(),
  ...overrides,
})

beforeEach(() => {
  jest.clearAllMocks()
  jest.spyOn(Date, 'now').mockReturnValue(NOW)
  activityMocks.markAttemptFailed.mockResolvedValue(undefined)
  patchedMock.mockReturnValue(true)
})

afterEach(() => {
  jest.restoreAllMocks()
})

describe('ImportSupplierRecovery', () => {
  it('marks an attempt without a nonce failed without asking the provider', async () => {
    activityMocks.listPendingSubmittedAttempts.mockResolvedValue([attempt({ nonce: null })])

    await expect(ImportSupplierRecovery()).resolves.toEqual({ recovered: 0, failed: 1 })

    expect(activityMocks.markAttemptFailed).toHaveBeenCalledWith(7, expect.any(String))
    expect(activityMocks.checkProviderImportStatus).not.toHaveBeenCalled()
    expect(activityMocks.saveImportedSuppliers).not.toHaveBeenCalled()
  })

  it.each([
    ['submitted more than 24 hours ago', { submittedAt: new Date(NOW - 25 * HOUR).toISOString() }],
    ['created more than 24 hours ago and never stamped as submitted', { submittedAt: null, createdAt: new Date(NOW - 25 * HOUR).toISOString() }],
    ['without any timestamp', { submittedAt: null, createdAt: null }],
    ['submitted more than 24 hours ago (Date value)', { submittedAt: new Date(NOW - 25 * HOUR) }],
  ])('marks an attempt %s failed without asking the provider', async (_label, overrides) => {
    activityMocks.listPendingSubmittedAttempts.mockResolvedValue([attempt(overrides)])

    await expect(ImportSupplierRecovery()).resolves.toEqual({ recovered: 0, failed: 1 })

    expect(activityMocks.markAttemptFailed).toHaveBeenCalledWith(7, expect.any(String))
    expect(activityMocks.checkProviderImportStatus).not.toHaveBeenCalled()
    expect(activityMocks.saveImportedSuppliers).not.toHaveBeenCalled()
  })

  it('leaves a young attempt with a nonce for the next run when the provider call throws', async () => {
    activityMocks.listPendingSubmittedAttempts.mockResolvedValue([attempt()])
    activityMocks.checkProviderImportStatus.mockRejectedValue(new Error('fetch failed'))

    await expect(ImportSupplierRecovery()).resolves.toEqual({ recovered: 0, failed: 0 })

    expect(activityMocks.checkProviderImportStatus).toHaveBeenCalledWith('pokt1provider', 'pokt1owner', 'nonce-1')
    expect(activityMocks.markAttemptFailed).not.toHaveBeenCalled()
    expect(activityMocks.saveImportedSuppliers).not.toHaveBeenCalled()
  })

  it('recovers a young attempt with a nonce that the provider completed', async () => {
    activityMocks.listPendingSubmittedAttempts.mockResolvedValue([attempt()])
    activityMocks.checkProviderImportStatus.mockResolvedValue({ status: 'completed', importedSupplierAddresses: ['pokt1s'] })

    await expect(ImportSupplierRecovery()).resolves.toEqual({ recovered: 1, failed: 0 })

    expect(activityMocks.saveImportedSuppliers).toHaveBeenCalledWith(7, ['pokt1s'], 'pokt1provider')
    expect(activityMocks.markAttemptCompleted).toHaveBeenCalledWith(7, ['pokt1s'])
  })

  it('keeps going with the other attempts when marking one failed throws', async () => {
    activityMocks.listPendingSubmittedAttempts.mockResolvedValue([attempt({ id: 1, nonce: null }), attempt({ id: 2 })])
    activityMocks.markAttemptFailed.mockRejectedValueOnce(new Error('db down'))
    activityMocks.checkProviderImportStatus.mockResolvedValue({ status: 'pending' })

    await expect(ImportSupplierRecovery()).resolves.toEqual({ recovered: 0, failed: 0 })

    expect(activityMocks.checkProviderImportStatus).toHaveBeenCalledTimes(1)
    expect(activityMocks.checkProviderImportStatus).toHaveBeenCalledWith('pokt1provider', 'pokt1owner', 'nonce-1')
  })
})

describe('a run recorded before the close-unrecoverable patch', () => {
  it('replays the old loop: asks the provider and closes nothing on its own', async () => {
    patchedMock.mockReturnValue(false)
    activityMocks.listPendingSubmittedAttempts.mockResolvedValue([
      attempt({ id: 1, nonce: null }),
      attempt({ id: 2, submittedAt: new Date(NOW - 48 * HOUR).toISOString() }),
    ])
    activityMocks.checkProviderImportStatus.mockResolvedValue({ status: 'pending' })

    await ImportSupplierRecovery()

    expect(patchedMock).toHaveBeenCalledWith('import-recovery-close-unrecoverable')
    expect(activityMocks.markAttemptFailed).not.toHaveBeenCalled()
    expect(activityMocks.checkProviderImportStatus).toHaveBeenCalledTimes(2)
    expect(activityMocks.checkProviderImportStatus).toHaveBeenNthCalledWith(1, 'pokt1provider', 'pokt1owner', undefined)
  })
})
