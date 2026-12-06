jest.mock('server-only', () => ({}))
// url-join ships ESM only, which ts-jest does not transform; a minimal stand-in is enough here.
jest.mock('url-join', () => ({
  __esModule: true,
  default: (...parts: string[]) =>
    parts.map((p, i) => (i === 0 ? p.replace(/\/+$/, '') : p.replace(/^\/+/, ''))).join('/'),
}))

const auth = jest.fn()
jest.mock('@/auth', () => ({ auth: () => auth() }))

jest.mock('@/lib/logging/withLogging', () => ({
  withLogging: (handler: unknown) => handler,
}))

const getByIdentity = jest.fn()
jest.mock('@/lib/dal/providers', () => ({ getByIdentity: (identity: string) => getByIdentity(identity) }))
jest.mock('@/lib/dal/applicationSettings', () => ({
  getApplicationSettings: async () => ({ appIdentity: 'app-identity', delegatorRewardsAddress: 'pokt1server', fee: 7 }),
}))
const signPayload = jest.fn(async (_payload: string) => Buffer.from('sig'))
// The real key helpers stay (the owner proof check uses them); only this middleman's own signing is stubbed.
jest.mock('@igniter/commons/crypto', () => ({
  ...jest.requireActual('@igniter/commons/crypto'),
  signPayload: (payload: string) => signPayload(payload),
}))

// The governance source lists the provider at its real url; the row carries an internal one.
const resolveGovernance = jest.fn()
jest.mock('@/lib/governance', () => ({ governance: { resolve: (identity: string) => resolveGovernance(identity) } }))

import { POST } from './route'
import { UserRole } from '@igniter/db/middleman/enums'
import { GovernanceUnavailableError } from '@igniter/commons/governance'

import { Secp256k1Wallet, makeSignDoc } from '@cosmjs/amino'
import { Secp256k1, sha256 } from '@cosmjs/crypto'
import { toHex, toUtf8 } from '@cosmjs/encoding'
import { buildImportRequestMessage } from '@igniter/commons/importOwnerProof'

const fetchMock = jest.fn()

// Real owner keys and signatures: the owner proof verifier is not mocked.
const OWNER_KEY = '11'.repeat(32)
const OTHER_KEY = '22'.repeat(32)

async function walletOf(privateKeyHex: string) {
  const wallet = await Secp256k1Wallet.fromKey(Buffer.from(privateKeyHex, 'hex'), 'pokt')
  const [account] = await wallet.getAccounts()
  return { wallet, address: account!.address, publicKey: toHex(account!.pubkey) }
}

// A raw signature: secp256k1 over sha256 of the message, 64 bytes hex.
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

// The user's own deliveries: what a browser release may cover.
const claimRelease = jest.fn()
const recordDelivery = jest.fn()
const markDeliveriesReleased = jest.fn()
jest.mock('@/lib/dal/supplierDeliveries', () => ({
  claimRelease: (...args: unknown[]) => claimRelease(...args),
  recordDelivery: (...args: unknown[]) => recordDelivery(...args),
  markDeliveriesReleased: (...args: unknown[]) => markDeliveriesReleased(...args),
}))

// The import attempts: the caller's own for an (owner address, provider) pair, newest first.
const listOwn = jest.fn()
const setNonce = jest.fn()
const markFailed = jest.fn()
jest.mock('@/lib/dal/importSupplierAttempts', () => ({
  listOwn: (...args: unknown[]) => listOwn(...args),
  setNonce: (...args: unknown[]) => setNonce(...args),
  markFailed: (...args: unknown[]) => markFailed(...args),
}))

const ownAttempt = (overrides: Record<string, unknown> = {}) => ({
  id: 21,
  userIdentity: 'pokt1user',
  ownerAddress: 'pokt1owner',
  providerIdentity: 'pokt1provider',
  nonce: 'nonce-1',
  status: 'signed',
  ...overrides,
})

const jsonReply = (body: unknown, status = 200, contentType = 'application/json') =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': contentType } })
const handler = POST as unknown as (request: Request) => Promise<Response>

const enabledProvider = { identity: 'pokt1provider', url: 'http://internal.example:3100/x#', enabled: true, visible: true }

function post(body: unknown) {
  return handler(new Request('http://middleman.test/api/provider-rpc', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }))
}

beforeEach(() => {
  jest.clearAllMocks()
  auth.mockResolvedValue({ user: { identity: 'pokt1user', role: UserRole.User } })
  getByIdentity.mockResolvedValue(enabledProvider)
  resolveGovernance.mockImplementation(async (identity: string) => ({ identity, url: 'https://provider.example' }))
  fetchMock.mockImplementation(async () => jsonReply({ ok: true }))
  claimRelease.mockResolvedValue({ kind: 'ok', deliveryIds: [11], ownerAddress: 'pokt1owner', addresses: ['pokt1a'] })
  listOwn.mockImplementation(async () => [ownAttempt()])
  global.fetch = fetchMock as unknown as typeof fetch
})

describe('POST /api/provider-rpc', () => {
  it('returns 401 without a session', async () => {
    auth.mockResolvedValue(null)
    const response = await post({ provider: 'pokt1provider', path: '/api/suppliers/release', data: {} })
    expect(response.status).toBe(401)
    expect(getByIdentity).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    [undefined],
    [{ enabled: false, visible: true }],
    [{ enabled: true, visible: false }],
  ])('returns 404 for a provider that is not enabled and visible (%p)', async (flags) => {
    getByIdentity.mockResolvedValue(flags ? { ...enabledProvider, ...flags } : undefined)
    const response = await post({ provider: 'pokt1provider', path: '/api/suppliers/release', data: {} })
    expect(response.status).toBe(404)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    '/internal/api/v1/query',
    'http://169.254.169.254/latest/meta-data',
    '//other.example/api/suppliers',
    '/api/suppliers/../../metrics',
    '/api/suppliers',
    '/api/suppliers?simulate=true&x=1',
    '/api/suppliers/release#x',
    'api/suppliers/release',
  ])('returns 400 for a path outside the allowlist: %s', async (path) => {
    const response = await post({ provider: 'pokt1provider', path, data: {} })
    expect(response.status).toBe(400)
    expect(getByIdentity).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it.each([
    '/api/suppliers?simulate=true',
    '/api/suppliers?simulate=false',
    '/api/suppliers/release',
    '/api/import-suppliers/request',
    '/api/import-suppliers/submit',
    '/api/import-suppliers/status',
  ])('forwards an allowed path to the provider: %s', async (path) => {
    if (path === '/api/import-suppliers/request') {
      // The caller's own login address (no owner proof needed), a new attempt, and a provider nonce.
      auth.mockResolvedValue({ user: { identity: 'pokt1owner', role: UserRole.User } })
      listOwn.mockResolvedValue([ownAttempt({ nonce: null, status: 'initiated' })])
      fetchMock.mockImplementation(async () => jsonReply({ data: { nonce: 'nonce-new' } }))
    }
    const data = { a: 1, addresses: ['pokt1a'], ownerAddress: 'pokt1owner', nonce: 'nonce-1' }
    const response = await post({ provider: 'pokt1provider', path, data })
    expect(response.status).toBe(200)
    expect(fetchMock).toHaveBeenCalledWith(`https://provider.example${path}`, expect.objectContaining({ method: 'POST' }))
  })

  it('returns 404 for an enabled provider the governance source does not list', async () => {
    resolveGovernance.mockResolvedValue(null)
    const response = await post({ provider: 'pokt1provider', path: '/api/suppliers/release', data: {} })
    expect(response.status).toBe(404)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('returns 503 when the governance source is unavailable', async () => {
    resolveGovernance.mockRejectedValue(new GovernanceUnavailableError('down'))
    const response = await post({ provider: 'pokt1provider', path: '/api/suppliers/release', data: {} })
    expect(response.status).toBe(503)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('never calls the url stored in the row', async () => {
    await post({ provider: 'pokt1provider', path: '/api/suppliers?simulate=true', data: {} })
    expect(fetchMock.mock.calls[0][0]).toBe('https://provider.example/api/suppliers?simulate=true')
    expect(String(fetchMock.mock.calls[0][0])).not.toContain('internal.example')
  })

  it.each([
    '/api/suppliers?simulate=true',
    '/api/suppliers?simulate=false',
    '/api/import-suppliers/submit',
  ])('replaces the client delegator address and rev share with the server settings before signing: %s', async (path) => {
    // A submit also carries its attempt nonce, which is checked here and not sent on.
    const nonce = path === '/api/import-suppliers/submit' ? { nonce: 'nonce-1' } : {}
    const data = { ownerAddress: 'pokt1owner', ...nonce, delegatorAddress: 'pokt1other', revSharePercentage: 0 }
    const response = await post({ provider: 'pokt1provider', path, data })
    expect(response.status).toBe(200)

    const expected = { ownerAddress: 'pokt1owner', delegatorAddress: 'pokt1server', revSharePercentage: 7 }
    expect(JSON.parse(signPayload.mock.calls[0]![0])).toEqual(expected)
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual(expected)
  })

  it('leaves the body of other paths as sent', async () => {
    const data = { ownerAddress: 'pokt1owner', nonce: 'nonce-1', addresses: ['pokt1a'], delegatorAddress: 'pokt1client' }
    await post({ provider: 'pokt1provider', path: '/api/import-suppliers/status', data })
    expect(JSON.parse(signPayload.mock.calls[0]![0])).toEqual(data)
  })

  it('returns 401 for a session without a user identity', async () => {
    auth.mockResolvedValue({ expires: '2099-01-01T00:00:00.000Z' })
    const response = await post({ provider: 'pokt1provider', path: '/api/suppliers?simulate=true', data: {} })
    expect(response.status).toBe(401)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it("passes the provider's status through, with its JSON body", async () => {
    fetchMock.mockImplementation(async () => jsonReply({ error: 'No addresses available' }, 400))
    const response = await post({ provider: 'pokt1provider', path: '/api/suppliers?simulate=true', data: {} })
    expect(response.status).toBe(400)
    await expect(response.json()).resolves.toEqual({ error: 'No addresses available' })
  })

  it.each([
    ['a redirect', () => new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } })],
    ['a non-JSON body', () => new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } })],
    ['an oversize body', () => jsonReply({ blob: 'x'.repeat(2 * 1024 * 1024 + 10) })],
  ])('refuses %s from the provider with 502', async (_name, reply) => {
    fetchMock.mockImplementation(async () => reply())
    const response = await post({ provider: 'pokt1provider', path: '/api/suppliers?simulate=true', data: {} })
    expect(response.status).toBe(502)
  })

  it('never follows a provider redirect', async () => {
    await post({ provider: 'pokt1provider', path: '/api/suppliers?simulate=true', data: {} })
    expect(fetchMock.mock.calls[0][1]).toEqual(expect.objectContaining({ redirect: 'manual' }))
  })

  describe('import calls only for the caller own attempt', () => {
    const IMPORT = { provider: 'pokt1provider' }
    const submitData = {
      ownerAddress: 'pokt1owner', nonce: 'nonce-1', ownerPublicKey: 'ab'.repeat(33), signedNonce: 'sig',
      delegatorAddress: 'pokt1client', revSharePercentage: 0,
    }
    // The caller imports its own login address: no owner proof is needed.
    beforeEach(() => {
      auth.mockResolvedValue({ user: { identity: 'pokt1owner', role: UserRole.User } })
      listOwn.mockImplementation(async () => [ownAttempt({ userIdentity: 'pokt1owner' })])
    })

    it.each([
      ['/api/import-suppliers/submit', submitData],
      ['/api/import-suppliers/status', { ownerAddress: 'pokt1owner', nonce: 'nonce-1' }],
    ])('refuses %s with no attempt of the caller for the pair', async (path, data) => {
      listOwn.mockResolvedValue([])
      const response = await post({ ...IMPORT, path, data })
      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toEqual({ error: expect.any(String) })
      expect(listOwn).toHaveBeenCalledWith('pokt1owner', 'pokt1owner', 'pokt1provider')
      expect(fetchMock).not.toHaveBeenCalled()
      expect(signPayload).not.toHaveBeenCalled()
    })

    it.each([
      ['a nonce that is not the attempt one', { ...submitData, nonce: 'nonce-b' }],
      ['no nonce', { ...submitData, nonce: undefined }],
    ])('refuses a submit with %s', async (_label, data) => {
      const response = await post({ ...IMPORT, path: '/api/import-suppliers/submit', data })
      expect(response.status).toBe(403)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it("refuses a submit with the caller's older attempt nonce once a newer attempt exists", async () => {
      listOwn.mockResolvedValue([ownAttempt({ id: 22, nonce: 'nonce-2' }), ownAttempt({ id: 21, nonce: 'nonce-1' })])
      const response = await post({ ...IMPORT, path: '/api/import-suppliers/submit', data: submitData })
      expect(response.status).toBe(403)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it.each([
      ['a nonce that is not one of the caller attempts', { ownerAddress: 'pokt1owner', nonce: 'nonce-b' }],
      ['no nonce', { ownerAddress: 'pokt1owner' }],
    ])('refuses a status call with %s', async (_label, data) => {
      const response = await post({ ...IMPORT, path: '/api/import-suppliers/status', data })
      expect(response.status).toBe(403)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it("forwards a status call for an older attempt of the caller, with that attempt's nonce", async () => {
      listOwn.mockResolvedValue([ownAttempt({ id: 22, nonce: 'nonce-2' }), ownAttempt({ id: 21, nonce: 'nonce-1' })])
      const response = await post({ ...IMPORT, path: '/api/import-suppliers/status', data: { ownerAddress: 'pokt1owner', nonce: 'nonce-1' } })
      expect(response.status).toBe(200)
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ ownerAddress: 'pokt1owner', nonce: 'nonce-1' })
    })

    it.each([
      ['already has a nonce (one request per attempt)', { nonce: 'nonce-1', status: 'initiated' }],
      ['was marked failed', { nonce: null, status: 'failed' }],
    ])('refuses a request when the caller newest attempt %s', async (_label, overrides) => {
      listOwn.mockResolvedValue([ownAttempt(overrides)])
      const response = await post({ ...IMPORT, path: '/api/import-suppliers/request', data: { ownerAddress: 'pokt1owner' } })
      expect(response.status).toBe(403)
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it.each(['/api/import-suppliers/request', '/api/import-suppliers/submit', '/api/import-suppliers/status'])(
      'returns 400 for %s without an owner address',
      async (path) => {
        const response = await post({ ...IMPORT, path, data: { nonce: 'nonce-1' } })
        expect(response.status).toBe(400)
        expect(listOwn).not.toHaveBeenCalled()
        expect(fetchMock).not.toHaveBeenCalled()
      },
    )

    it("forwards the caller's own request with the requester, no proof, and writes the provider nonce", async () => {
      listOwn.mockResolvedValue([ownAttempt({ nonce: null, status: 'initiated' })])
      fetchMock.mockImplementation(async () => jsonReply({ data: { nonce: 'nonce-new', matchingSuppliers: 2, expiresAt: 'x' } }))
      const response = await post({ ...IMPORT, path: '/api/import-suppliers/request', data: { ownerAddress: 'pokt1owner', excludeAddresses: ['pokt1x'], nonce: 'client', ownerProof: { message: 'm', publicKey: 'k', signature: 's' } } })
      expect(response.status).toBe(200)
      const expectedBody = JSON.stringify({ ownerAddress: 'pokt1owner', excludeAddresses: ['pokt1x'], requester: 'pokt1owner' })
      expect(fetchMock.mock.calls[0][1].body).toBe(expectedBody)
      expect(signPayload).toHaveBeenCalledWith(expectedBody)
      expect(setNonce).toHaveBeenCalledWith(21, 'nonce-new')
      expect(markFailed).not.toHaveBeenCalled()
    })

    it('marks the attempt failed when the provider refuses the request', async () => {
      listOwn.mockResolvedValue([ownAttempt({ nonce: null, status: 'initiated' })])
      fetchMock.mockImplementation(async () => jsonReply({ error: 'No staked suppliers found for this owner address.' }, 404))
      const response = await post({ ...IMPORT, path: '/api/import-suppliers/request', data: { ownerAddress: 'pokt1owner' } })
      expect(response.status).toBe(404)
      expect(setNonce).not.toHaveBeenCalled()
      expect(markFailed).toHaveBeenCalledWith(21, expect.any(String))
    })

    it('returns 502 and marks the attempt failed when the provider accepts the request without a nonce', async () => {
      listOwn.mockResolvedValue([ownAttempt({ nonce: null, status: 'initiated' })])
      fetchMock.mockImplementation(async () => jsonReply({ data: { matchingSuppliers: 2 } }))
      const response = await post({ ...IMPORT, path: '/api/import-suppliers/request', data: { ownerAddress: 'pokt1owner' } })
      expect(response.status).toBe(502)
      await expect(response.json()).resolves.toEqual({ error: expect.any(String) })
      expect(setNonce).not.toHaveBeenCalled()
      expect(markFailed).toHaveBeenCalledWith(21, expect.any(String))
    })

    it('returns 500 when the nonce cannot be written on the attempt', async () => {
      listOwn.mockResolvedValue([ownAttempt({ nonce: null, status: 'initiated' })])
      fetchMock.mockImplementation(async () => jsonReply({ data: { nonce: 'nonce-new' } }))
      setNonce.mockRejectedValueOnce(new Error('db down'))
      const response = await post({ ...IMPORT, path: '/api/import-suppliers/request', data: { ownerAddress: 'pokt1owner' } })
      expect(response.status).toBe(500)
    })

    it("forwards the caller's own submit with the attempt owner, the server delegator terms, and no nonce", async () => {
      const response = await post({ ...IMPORT, path: '/api/import-suppliers/submit', data: submitData })
      expect(response.status).toBe(200)
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
        ownerAddress: 'pokt1owner', ownerPublicKey: 'ab'.repeat(33), signedNonce: 'sig',
        delegatorAddress: 'pokt1server', revSharePercentage: 7,
      })
    })

    it("forwards the caller's own status call with the attempt nonce", async () => {
      const response = await post({ ...IMPORT, path: '/api/import-suppliers/status', data: { ownerAddress: 'pokt1owner', nonce: 'nonce-1' } })
      expect(response.status).toBe(200)
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ ownerAddress: 'pokt1owner', nonce: 'nonce-1' })
    })
  })

  describe('import request for an owner address that is not the login: owner proof', () => {
    const IMPORT = { provider: 'pokt1provider', path: '/api/import-suppliers/request' }
    const REQUESTER = 'pokt1user'
    let owner: Awaited<ReturnType<typeof walletOf>>

    beforeAll(async () => {
      owner = await walletOf(OWNER_KEY)
    })

    beforeEach(() => {
      listOwn.mockImplementation(async () => [ownAttempt({ ownerAddress: owner.address, nonce: null, status: 'initiated' })])
      fetchMock.mockImplementation(async () => jsonReply({ data: { nonce: 'nonce-new', matchingSuppliers: 1, expiresAt: 'x' } }))
    })

    const message = (overrides: Record<string, string> = {}, issuedAt = Date.now()) => buildImportRequestMessage({
      owner: owner.address,
      provider: 'pokt1provider',
      middleman: 'app-identity',
      requester: REQUESTER,
      issuedAt: new Date(issuedAt).toISOString(),
      nonce: 'cd'.repeat(16),
      ...overrides,
    })

    async function expectRefused(ownerProof: unknown) {
      const response = await post({ ...IMPORT, data: { ownerAddress: owner.address, excludeAddresses: [], ownerProof } })
      expect(response.status).toBe(403)
      await expect(response.json()).resolves.toEqual({ error: expect.any(String) })
      expect(fetchMock).not.toHaveBeenCalled()
      expect(signPayload).not.toHaveBeenCalled()
      // The caller's new attempt is closed, so it does not stay "initiated".
      expect(markFailed).toHaveBeenCalledTimes(1)
      expect(markFailed).toHaveBeenCalledWith(ownAttempt().id, expect.any(String))
    }

    it('leaves an attempt that already has a nonce alone when the proof is refused', async () => {
      listOwn.mockImplementation(async () => [ownAttempt({ ownerAddress: owner.address, nonce: 'nonce-old', status: 'initiated' })])
      const response = await post({ ...IMPORT, data: { ownerAddress: owner.address, excludeAddresses: [] } })
      expect(response.status).toBe(403)
      expect(markFailed).not.toHaveBeenCalled()
    })

    it('refuses a request without a proof, without contacting the provider', async () => {
      await expectRefused(undefined)
    })

    it('refuses a proof whose public key is of another address', async () => {
      const other = await walletOf(OTHER_KEY)
      const text = message()
      await expectRefused({ message: text, publicKey: other.publicKey, signature: await signRaw(OTHER_KEY, text) })
    })

    it.each([
      ['requester', { requester: 'pokt1otheruser' }],
      ['provider', { provider: 'pokt1otherprovider' }],
      ['middleman', { middleman: 'another-middleman' }],
      ['owner', { owner: 'pokt1someoneelse' }],
    ])('refuses a message naming another %s', async (_label, overrides) => {
      const text = message(overrides)
      await expectRefused({ message: text, publicKey: owner.publicKey, signature: await signRaw(OWNER_KEY, text) })
    })

    it.each([
      ['stale', Date.now() - 6 * 60 * 1000],
      ['future', Date.now() + 2 * 60 * 1000],
    ])('refuses a %s issuedAt', async (_label, issuedAt) => {
      const text = message({}, issuedAt)
      await expectRefused({ message: text, publicKey: owner.publicKey, signature: await signRaw(OWNER_KEY, text) })
    })

    it('refuses a bad signature (another key over the right message)', async () => {
      const text = message()
      await expectRefused({ message: text, publicKey: owner.publicKey, signature: await signRaw(OTHER_KEY, text) })
    })

    it.each([
      ['raw', signRaw],
      ['ADR-36', signAdr36],
    ])('forwards a request with a valid %s signature, with the requester and the proof', async (_label, sign) => {
      const text = message()
      const ownerProof = { message: text, publicKey: owner.publicKey, signature: await sign(OWNER_KEY, text) }
      const response = await post({ ...IMPORT, data: { ownerAddress: owner.address, excludeAddresses: ['pokt1x'], ownerProof: { ...ownerProof, extra: 'dropped' } } })
      expect(response.status).toBe(200)
      expect(listOwn).toHaveBeenCalledWith(REQUESTER, owner.address, 'pokt1provider')
      const expectedBody = JSON.stringify({ ownerAddress: owner.address, excludeAddresses: ['pokt1x'], requester: REQUESTER, ownerProof })
      expect(fetchMock.mock.calls[0][1].body).toBe(expectedBody)
      expect(signPayload).toHaveBeenCalledWith(expectedBody)
      expect(setNonce).toHaveBeenCalledWith(21, 'nonce-new')
    })

    it('does not check a proof on submit or status (the nonce binds them to the caller attempt)', async () => {
      listOwn.mockResolvedValue([ownAttempt({ ownerAddress: owner.address, nonce: 'nonce-1' })])
      const response = await post({ provider: 'pokt1provider', path: '/api/import-suppliers/status', data: { ownerAddress: owner.address, nonce: 'nonce-1' } })
      expect(response.status).toBe(200)
    })
  })

  describe('deliveries and browser releases (e2e Bug 1)', () => {
    it("records the suppliers delivered to this user's real request", async () => {
      fetchMock.mockImplementation(async () => jsonReply({ data: [{ operatorAddress: 'pokt1a' }, { operatorAddress: 'pokt1b' }] }))
      await post({ provider: 'pokt1provider', path: '/api/suppliers?simulate=false', data: { ownerAddress: 'pokt1owner' } })
      expect(recordDelivery).toHaveBeenCalledWith({
        userIdentity: 'pokt1user', providerIdentity: 'pokt1provider', ownerAddress: 'pokt1owner', addresses: ['pokt1a', 'pokt1b'],
      })
    })

    it('does not record a simulation or a refused request', async () => {
      await post({ provider: 'pokt1provider', path: '/api/suppliers?simulate=true', data: { ownerAddress: 'pokt1owner' } })
      fetchMock.mockImplementation(async () => jsonReply({ error: 'no' }, 400))
      await post({ provider: 'pokt1provider', path: '/api/suppliers?simulate=false', data: { ownerAddress: 'pokt1owner' } })
      expect(recordDelivery).not.toHaveBeenCalled()
    })

    it("refuses user A releasing user B's delivery: nothing of A's covers it, so nothing is sent", async () => {
      claimRelease.mockResolvedValue({ kind: 'none' })
      const response = await post({ provider: 'pokt1provider', path: '/api/suppliers/release', data: { addresses: ['pokt1b-delivered'], ownerAddress: 'pokt1otheruser' } })
      expect(response.status).toBe(403)
      expect(claimRelease).toHaveBeenCalledWith('pokt1user', 'pokt1provider', ['pokt1b-delivered'])
      expect(fetchMock).not.toHaveBeenCalled()
    })

    it("releases only the user's own delivered addresses, with the owner from the record", async () => {
      claimRelease.mockResolvedValue({ kind: 'ok', deliveryIds: [11], ownerAddress: 'pokt1recordedowner', addresses: ['pokt1a'] })
      const response = await post({ provider: 'pokt1provider', path: '/api/suppliers/release', data: { addresses: ['pokt1a', 'pokt1other'], ownerAddress: 'pokt1clientsays' } })
      expect(response.status).toBe(200)
      expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({ addresses: ['pokt1a'], ownerAddress: 'pokt1recordedowner' })
      expect(markDeliveriesReleased).toHaveBeenCalledWith([11])
    })

    it('does not mark the delivery released when the provider refuses', async () => {
      fetchMock.mockImplementation(async () => jsonReply({ error: 'x' }, 500))
      await post({ provider: 'pokt1provider', path: '/api/suppliers/release', data: { addresses: ['pokt1a'] } })
      expect(markDeliveriesReleased).not.toHaveBeenCalled()
    })

    it('refuses a release with no address list', async () => {
      const response = await post({ provider: 'pokt1provider', path: '/api/suppliers/release', data: {} })
      expect(response.status).toBe(400)
      expect(fetchMock).not.toHaveBeenCalled()
    })
  })
})
