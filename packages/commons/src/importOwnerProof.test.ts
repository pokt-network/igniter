import { Secp256k1Wallet, makeSignDoc } from '@cosmjs/amino'
import { Secp256k1, sha256 } from '@cosmjs/crypto'
import { toHex, toUtf8 } from '@cosmjs/encoding'
import {
  buildImportRequestMessage,
  newImportRequestMessage,
  verifyImportOwnerProof,
  type ImportRequestParties,
} from './importOwnerProof'

const OWNER_KEY = '11'.repeat(32)
const OTHER_KEY = '22'.repeat(32)

async function walletOf(privateKeyHex: string) {
  const wallet = await Secp256k1Wallet.fromKey(Buffer.from(privateKeyHex, 'hex'), 'pokt')
  const [account] = await wallet.getAccounts()
  return { wallet, address: account!.address, publicKey: toHex(account!.pubkey) }
}

// A raw signature: secp256k1 over sha256 of the message, 64 bytes hex (what verifySignature takes).
async function signRaw(privateKeyHex: string, message: string) {
  const signature = await Secp256k1.createSignature(sha256(toUtf8(message)), Buffer.from(privateKeyHex, 'hex'))
  return toHex(signature.toFixedLength().subarray(0, 64))
}

// An ADR-36 signature, as Keplr's signArbitrary makes it (base64).
async function signAdr36(privateKeyHex: string, message: string) {
  const { wallet, address } = await walletOf(privateKeyHex)
  const doc = makeSignDoc(
    [{ type: 'sign/MsgSignData', value: { signer: address, data: Buffer.from(message).toString('base64') } }],
    { amount: [], gas: '0' }, '', '', 0, 0,
  )
  return (await wallet.signAmino(address, doc)).signature.signature
}

const NOW = Date.parse('2026-01-15T12:00:00.000Z')

async function setup(overrides: Partial<ImportRequestParties> = {}, issuedAt = NOW) {
  const owner = await walletOf(OWNER_KEY)
  const parties: ImportRequestParties = {
    owner: owner.address, provider: 'provider-identity', middleman: 'middleman-identity', requester: 'pokt1requester',
  }
  const message = newImportRequestMessage({ ...parties, ...overrides }, issuedAt)
  return { parties, owner, message }
}

describe('import request owner proof', () => {
  it('builds the same message for the same fields', () => {
    const fields = { owner: 'o', provider: 'p', middleman: 'm', requester: 'r', issuedAt: '2026-01-15T12:00:00.000Z', nonce: 'ab'.repeat(16) }
    expect(buildImportRequestMessage(fields)).toBe(
      `Igniter import request\nowner: o\nprovider: p\nmiddleman: m\nrequester: r\nissuedAt: 2026-01-15T12:00:00.000Z\nnonce: ${'ab'.repeat(16)}`,
    )
  })

  it('verifies when each side holds the provider and middleman identities in another form', async () => {
    // The middleman signs with the compressed public keys (as governance and its settings hold
    // them); the provider checks with the addresses, in upper case: same canonical message.
    const provider = await walletOf(OTHER_KEY)
    const middleman = await walletOf('33'.repeat(32))
    const { parties, owner, message } = await setup({ provider: provider.publicKey, middleman: middleman.publicKey.toUpperCase() })
    const expected = { ...parties, provider: provider.address.toUpperCase(), middleman: middleman.address }
    const proof = { message, publicKey: owner.publicKey, signature: await signRaw(OWNER_KEY, message) }
    await expect(verifyImportOwnerProof(proof, expected, NOW)).resolves.toEqual({ ok: true })
    // A different provider still fails.
    const other = { ...expected, provider: (await walletOf('44'.repeat(32))).address }
    await expect(verifyImportOwnerProof(proof, other, NOW)).resolves.toMatchObject({ ok: false })
  })

  it('accepts a raw signature and an ADR-36 signature by the owner key', async () => {
    const { parties, owner, message } = await setup()
    const raw = { message, publicKey: owner.publicKey, signature: await signRaw(OWNER_KEY, message) }
    const adr36 = { message, publicKey: owner.publicKey, signature: await signAdr36(OWNER_KEY, message) }
    await expect(verifyImportOwnerProof(raw, parties, NOW)).resolves.toEqual({ ok: true })
    await expect(verifyImportOwnerProof(adr36, parties, NOW)).resolves.toEqual({ ok: true })
  })

  it.each([undefined, null, {}, { message: 'm', publicKey: 'k' }, { message: '', publicKey: 'k', signature: 's' }])(
    'refuses a missing or incomplete proof (%p)',
    async (proof) => {
      const { parties } = await setup()
      await expect(verifyImportOwnerProof(proof, parties, NOW)).resolves.toEqual({ ok: false, reason: 'owner proof missing' })
    },
  )

  it('refuses a public key of another address, even with a valid signature by it', async () => {
    const { parties, message } = await setup()
    const other = await walletOf(OTHER_KEY)
    const proof = { message, publicKey: other.publicKey, signature: await signRaw(OTHER_KEY, message) }
    await expect(verifyImportOwnerProof(proof, parties, NOW)).resolves.toMatchObject({ ok: false, reason: expect.stringContaining('does not match owner') })
  })

  it.each(['owner', 'provider', 'middleman', 'requester'] as const)('refuses a message naming another %s', async (field) => {
    const { parties, owner, message } = await setup({ [field]: 'someone-else' })
    const proof = { message, publicKey: owner.publicKey, signature: await signRaw(OWNER_KEY, message) }
    await expect(verifyImportOwnerProof(proof, parties, NOW)).resolves.toEqual({ ok: false, reason: 'owner proof message does not match the request' })
  })

  it('refuses a message with an extra line', async () => {
    const { parties, owner, message } = await setup()
    const tampered = `${message}\nrequester: pokt1other`
    const proof = { message: tampered, publicKey: owner.publicKey, signature: await signRaw(OWNER_KEY, tampered) }
    await expect(verifyImportOwnerProof(proof, parties, NOW)).resolves.toMatchObject({ ok: false })
  })

  it.each([
    ['older than 5 minutes', NOW - 5 * 60 * 1000 - 1, 'owner proof expired'],
    ['more than 1 minute ahead', NOW + 60 * 1000 + 1, 'owner proof issued in the future'],
  ])('refuses a message issued %s', async (_label, issuedAt, reason) => {
    const { parties, owner, message } = await setup({}, issuedAt)
    const proof = { message, publicKey: owner.publicKey, signature: await signRaw(OWNER_KEY, message) }
    await expect(verifyImportOwnerProof(proof, parties, NOW)).resolves.toEqual({ ok: false, reason })
  })

  it('accepts the edges of the window', async () => {
    for (const issuedAt of [NOW - 5 * 60 * 1000, NOW + 60 * 1000]) {
      const { parties, owner, message } = await setup({}, issuedAt)
      const proof = { message, publicKey: owner.publicKey, signature: await signRaw(OWNER_KEY, message) }
      await expect(verifyImportOwnerProof(proof, parties, NOW)).resolves.toEqual({ ok: true })
    }
  })

  it('refuses a signature by another key and a signature of another message', async () => {
    const { parties, owner, message } = await setup()
    const byOther = { message, publicKey: owner.publicKey, signature: await signRaw(OTHER_KEY, message) }
    const ofOther = { message, publicKey: owner.publicKey, signature: await signAdr36(OWNER_KEY, `${message} `) }
    await expect(verifyImportOwnerProof(byOther, parties, NOW)).resolves.toEqual({ ok: false, reason: 'owner proof signature is invalid' })
    await expect(verifyImportOwnerProof(ofOther, parties, NOW)).resolves.toEqual({ ok: false, reason: 'owner proof signature is invalid' })
  })
})
