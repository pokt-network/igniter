jest.mock('server-only', () => ({}))

import { Secp256k1Wallet, makeSignDoc } from '@cosmjs/amino'
import { Secp256k1, sha256 } from '@cosmjs/crypto'
import { toHex, toUtf8 } from '@cosmjs/encoding'
import { REQUEST_IDENTITY_HEADER } from '@igniter/commons/constants'
import { buildImportRequestMessage } from '@igniter/commons/importOwnerProof'

// The delegator's request signature is not under test here: it passes, for the middleman 'delegator-a'.
jest.mock('@/lib/utils/routes', () => ({
  truncateIdentity: (id: string) => id,
  ensureApplicationIsBootstrapped: async () => undefined,
  validateRequestSignature: async (request: Request) => ({
    delegator: { identity: 'delegator-a', name: 'A' },
    data: await request.json(),
  }),
}))

// This provider's own identity.
jest.mock('@/lib/dal/applicationSettings', () => ({
  getApplicationSettings: async () => ({ appIdentity: 'provider-self' }),
}))

const cancelPendingRequests = jest.fn(async () => 0)
const createImportRequest = jest.fn(async () => ({ id: 1, nonce: 'n', expiresAt: new Date() }))
const findSuppliersByOwner = jest.fn(async () => [{ address: 'pokt1supplier', publicKey: 'p', addressGroup: null }])
jest.mock('@/lib/dal/importSupplierRequests', () => ({
  cancelPendingRequests: (...args: unknown[]) => cancelPendingRequests(...(args as [])),
  createImportRequest: (...args: unknown[]) => createImportRequest(...(args as [])),
  findSuppliersByOwner: (...args: unknown[]) => findSuppliersByOwner(...(args as [])),
}))

import { POST } from './route'

const OWNER_KEY = '11'.repeat(32)
const OTHER_KEY = '22'.repeat(32)
const REQUESTER = 'pokt1requester'

async function walletOf(privateKeyHex: string) {
  const wallet = await Secp256k1Wallet.fromKey(Buffer.from(privateKeyHex, 'hex'), 'pokt')
  const [account] = await wallet.getAccounts()
  return { wallet, address: account!.address, publicKey: toHex(account!.pubkey) }
}

async function signRaw(privateKeyHex: string, message: string) {
  const signature = await Secp256k1.createSignature(sha256(toUtf8(message)), Buffer.from(privateKeyHex, 'hex'))
  return toHex(signature.toFixedLength().subarray(0, 64))
}

// As Keplr's signArbitrary signs (ADR-36).
async function signAdr36(privateKeyHex: string, message: string) {
  const { wallet, address } = await walletOf(privateKeyHex)
  const doc = makeSignDoc(
    [{ type: 'sign/MsgSignData', value: { signer: address, data: Buffer.from(message).toString('base64') } }],
    { amount: [], gas: '0' }, '', '', 0, 0,
  )
  return (await wallet.signAmino(address, doc)).signature.signature
}

let owner: Awaited<ReturnType<typeof walletOf>>

function message(overrides: Record<string, string> = {}, issuedAt = Date.now()) {
  return buildImportRequestMessage({
    owner: owner.address,
    provider: 'provider-self',
    middleman: 'delegator-a',
    requester: REQUESTER,
    issuedAt: new Date(issuedAt).toISOString(),
    nonce: 'ab'.repeat(16),
    ...overrides,
  })
}

async function rawProof(text: string, key = OWNER_KEY, publicKey = owner.publicKey) {
  return { message: text, publicKey, signature: await signRaw(key, text) }
}

function post(payload: unknown) {
  return (POST as unknown as (request: Request) => Promise<Response>)(new Request('http://localhost/api/import-suppliers/request', {
    method: 'POST',
    headers: { [REQUEST_IDENTITY_HEADER]: 'delegator-a' },
    body: JSON.stringify(payload),
  }))
}

beforeAll(async () => {
  owner = await walletOf(OWNER_KEY)
})

beforeEach(() => {
  jest.clearAllMocks()
})

async function expectRefused(payload: unknown) {
  const response = await post(payload)
  expect(response.status).toBe(403)
  await expect(response.json()).resolves.toEqual({ error: expect.any(String) })
  expect(cancelPendingRequests).not.toHaveBeenCalled()
  expect(createImportRequest).not.toHaveBeenCalled()
}

describe('import suppliers request: owner proof', () => {
  it('accepts a request without requester from an older middleman (legacy transition)', async () => {
    const response = await post({ ownerAddress: owner.address })
    expect(response.status).toBe(200)
    expect(createImportRequest).toHaveBeenCalled()
  })

  it('accepts a requester that is the owner address without a proof', async () => {
    const response = await post({ ownerAddress: owner.address, requester: owner.address })
    expect(response.status).toBe(200)
    expect(cancelPendingRequests).toHaveBeenCalledWith(owner.address, 'delegator-a')
    expect(createImportRequest).toHaveBeenCalled()
  })

  it('refuses another requester without a proof, before cancelling or creating anything', async () => {
    await expectRefused({ ownerAddress: owner.address, requester: REQUESTER })
  })

  it('refuses a proof whose public key is of another address', async () => {
    const other = await walletOf(OTHER_KEY)
    await expectRefused({ ownerAddress: owner.address, requester: REQUESTER, ownerProof: await rawProof(message(), OTHER_KEY, other.publicKey) })
  })

  it.each([
    ['owner', { owner: 'pokt1someoneelse' }],
    ['provider', { provider: 'another-provider' }],
    ['middleman', { middleman: 'delegator-b' }],
    ['requester', { requester: 'pokt1otheruser' }],
  ])('refuses a message naming another %s', async (_label, overrides) => {
    await expectRefused({ ownerAddress: owner.address, requester: REQUESTER, ownerProof: await rawProof(message(overrides)) })
  })

  it.each([
    ['stale', Date.now() - 6 * 60 * 1000],
    ['future', Date.now() + 2 * 60 * 1000],
  ])('refuses a %s issuedAt', async (_label, issuedAt) => {
    await expectRefused({ ownerAddress: owner.address, requester: REQUESTER, ownerProof: await rawProof(message({}, issuedAt)) })
  })

  it('refuses a signature by another key over the right message', async () => {
    await expectRefused({ ownerAddress: owner.address, requester: REQUESTER, ownerProof: await rawProof(message(), OTHER_KEY) })
  })

  it('accepts a valid raw signature', async () => {
    const response = await post({ ownerAddress: owner.address, requester: REQUESTER, ownerProof: await rawProof(message()) })
    expect(response.status).toBe(200)
    expect(createImportRequest).toHaveBeenCalled()
  })

  it('accepts a valid ADR-36 signature', async () => {
    const text = message()
    const response = await post({
      ownerAddress: owner.address,
      requester: REQUESTER,
      ownerProof: { message: text, publicKey: owner.publicKey, signature: await signAdr36(OWNER_KEY, text) },
    })
    expect(response.status).toBe(200)
    expect(createImportRequest).toHaveBeenCalled()
  })
})
