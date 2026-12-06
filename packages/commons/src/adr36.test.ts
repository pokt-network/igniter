import { Secp256k1Wallet, makeSignDoc } from '@cosmjs/amino'
import { toHex } from '@cosmjs/encoding'
import { verifyAdr36Signature } from './adr36'

// A real ADR-36 signature, made the way Keplr's signArbitrary does: an amino sign doc with one
// sign/MsgSignData message, empty chain id, zero account number and sequence.
async function signArbitrary(privateKeyHex: string, payload: string) {
  const wallet = await Secp256k1Wallet.fromKey(Buffer.from(privateKeyHex, 'hex'), 'pokt')
  const [account] = await wallet.getAccounts()
  const doc = makeSignDoc(
    [{ type: 'sign/MsgSignData', value: { signer: account!.address, data: Buffer.from(payload).toString('base64') } }],
    { amount: [], gas: '0' },
    '',
    '',
    0,
    0,
  )
  const { signature } = await wallet.signAmino(account!.address, doc)
  return { address: account!.address, publicKeyHex: toHex(account!.pubkey), signature: signature.signature }
}

const KEY_A = '11'.repeat(32)
const KEY_B = '22'.repeat(32)

describe('verifyAdr36Signature', () => {
  it('accepts a signArbitrary signature of the payload', async () => {
    const s = await signArbitrary(KEY_A, 'hello')
    await expect(verifyAdr36Signature('hello', s.address, s.publicKeyHex, s.signature)).resolves.toBe(true)
  })

  it('refuses another payload, another signer address or another key', async () => {
    const a = await signArbitrary(KEY_A, 'hello')
    const b = await signArbitrary(KEY_B, 'hello')
    await expect(verifyAdr36Signature('hullo', a.address, a.publicKeyHex, a.signature)).resolves.toBe(false)
    await expect(verifyAdr36Signature('hello', b.address, a.publicKeyHex, a.signature)).resolves.toBe(false)
    await expect(verifyAdr36Signature('hello', a.address, b.publicKeyHex, a.signature)).resolves.toBe(false)
  })

  it('returns false instead of throwing on a malformed key or signature', async () => {
    const s = await signArbitrary(KEY_A, 'hello')
    await expect(verifyAdr36Signature('hello', s.address, 'zz', s.signature)).resolves.toBe(false)
    await expect(verifyAdr36Signature('hello', s.address, s.publicKeyHex, '')).resolves.toBe(false)
  })
})
