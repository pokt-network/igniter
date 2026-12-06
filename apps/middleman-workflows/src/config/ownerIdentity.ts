import { cleanEnv, makeValidator } from 'envalid'
import { normalizeIdentityToAddress } from '@igniter/commons/crypto'

// Same rule as the middleman's OWNER_IDENTITY (apps/middleman/src/config/env.ts), except that
// unset is allowed here: without an owner, no channel is delivered to (see ownerIdentity()).
const optionalPoktAddress = makeValidator<string>((input) => {
  if (input === '') return ''
  if (!/^pokt1[a-z0-9]{38,43}$/.test(input)) {
    throw new Error(`Invalid POKT bech32 address. Expected format: pokt1... Received: ${input.substring(0, 10)}...`)
  }
  return input
})

/**
 * The middleman owner (the same OWNER_IDENTITY the middleman reads), or null when it is not set.
 * Read from the environment on each call, so it is not evaluated when this module is imported.
 * Throws on a value that is not a POKT address; the worker reads it once at startup so a bad value
 * stops the worker there.
 */
export function ownerIdentity(source: NodeJS.ProcessEnv = process.env): string | null {
  const { OWNER_IDENTITY } = cleanEnv(
    { OWNER_IDENTITY: source.OWNER_IDENTITY },
    {
      OWNER_IDENTITY: optionalPoktAddress({
        default: '',
        desc: 'The user identity of the owner of the middleman app (the middleman OWNER_IDENTITY).',
      }),
    },
    { reporter: null },
  )
  return OWNER_IDENTITY === '' ? null : normalizeIdentityToAddress(OWNER_IDENTITY)
}
