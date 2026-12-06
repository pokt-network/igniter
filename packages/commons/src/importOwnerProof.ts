/**
 * The owner proof of an import request: when a user asks to import the suppliers of an owner
 * address that is not their own login, the owner address wallet signs a message naming the owner,
 * the provider, the middleman, the requester (the logged-in identity) and a time. The middleman
 * checks it before forwarding /api/import-suppliers/request, and the provider checks it again
 * before it cancels or creates a request. Both use the functions here, so there is one format.
 *
 * Binding the requester to the session stops one user replaying another user's proof, and the
 * issuedAt window bounds a replay by the same user, so no used-nonce store is needed.
 */
import { randomBytes } from 'node:crypto';
import { normalizeIdentityToAddress, pubkeyToAddress, verifySignature } from './crypto';
import { verifyAdr36Signature } from './adr36';

export const IMPORT_REQUEST_MESSAGE_TITLE = 'Igniter import request';
export const IMPORT_REQUEST_MAX_AGE_MS = 5 * 60 * 1000;
export const IMPORT_REQUEST_MAX_CLOCK_SKEW_MS = 60 * 1000;

export interface ImportRequestParties {
  /** The owner address whose suppliers are imported (it signs the message). */
  owner: string;
  /** The provider's identity. */
  provider: string;
  /** The middleman's identity (its compressed public key, as sent in its request header). */
  middleman: string;
  /** The logged-in identity of the user asking for the import. */
  requester: string;
}

export interface ImportRequestFields extends ImportRequestParties {
  /** ISO-8601 UTC, as produced by Date.prototype.toISOString. */
  issuedAt: string;
  /** 16 random bytes, hex. */
  nonce: string;
}

export interface ImportOwnerProof {
  message: string;
  /** The owner's compressed secp256k1 public key, hex. */
  publicKey: string;
  /** A raw signature (hex) or an ADR-36 one (base64), as the wallet returned it. */
  signature: string;
}

export type ImportOwnerProofResult = { ok: true } | { ok: false; reason: string };

/**
 * One spelling per identity, so the middleman and the provider build the same message even when
 * they hold an identity in different forms: the middleman takes the provider's identity from
 * governance and its own from its settings, the provider takes its own from its settings and the
 * middleman's from the request header. A compressed public key (hex) becomes its address; an
 * address is lowercased.
 */
export function canonicalIdentity(identity: string): string {
  const value = identity.trim().toLowerCase();
  if (/^0[23][0-9a-f]{64}$/.test(value)) {
    return pubkeyToAddress(value);
  }
  return normalizeIdentityToAddress(value);
}

/** The message the owner signs. Deterministic: the same fields always give the same string. */
export function buildImportRequestMessage(fields: ImportRequestFields): string {
  return [
    IMPORT_REQUEST_MESSAGE_TITLE,
    `owner: ${canonicalIdentity(fields.owner)}`,
    `provider: ${canonicalIdentity(fields.provider)}`,
    `middleman: ${canonicalIdentity(fields.middleman)}`,
    `requester: ${canonicalIdentity(fields.requester)}`,
    `issuedAt: ${fields.issuedAt}`,
    `nonce: ${fields.nonce}`,
  ].join('\n');
}

/** A new message for these parties, issued now with a fresh nonce. */
export function newImportRequestMessage(parties: ImportRequestParties, now: number = Date.now()): string {
  return buildImportRequestMessage({
    ...parties,
    issuedAt: new Date(now).toISOString(),
    nonce: randomBytes(16).toString('hex'),
  });
}

// Only the two values the verifier does not already know are read from the message; the whole
// message is then rebuilt from the expected parties and must be identical, so a field with another
// value, an extra line or a stray character is refused.
const ISSUED_AT_LINE = /^issuedAt: (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/m;
const NONCE_LINE = /^nonce: ([0-9a-f]{32})$/m;

/**
 * Checks an owner proof for the expected parties. The message must be exactly the one
 * buildImportRequestMessage gives for them, issued at most 5 minutes ago and at most 1 minute
 * ahead, signed by the key of the owner address (raw signature or ADR-36).
 */
export async function verifyImportOwnerProof(
  proof: unknown,
  expected: ImportRequestParties,
  now: number = Date.now(),
): Promise<ImportOwnerProofResult> {
  const p = proof as Partial<ImportOwnerProof> | null | undefined;
  if (
    !p || typeof p !== 'object' ||
    typeof p.message !== 'string' || typeof p.publicKey !== 'string' || typeof p.signature !== 'string' ||
    !p.message || !p.publicKey || !p.signature
  ) {
    return { ok: false, reason: 'owner proof missing' };
  }

  let derivedAddress: string;
  try {
    derivedAddress = pubkeyToAddress(p.publicKey);
  } catch {
    return { ok: false, reason: 'owner proof public key is invalid' };
  }
  if (derivedAddress !== canonicalIdentity(expected.owner)) {
    return { ok: false, reason: 'owner proof public key does not match owner address' };
  }

  const issuedAt = ISSUED_AT_LINE.exec(p.message)?.[1];
  const nonce = NONCE_LINE.exec(p.message)?.[1];
  if (!issuedAt || !nonce || p.message !== buildImportRequestMessage({ ...expected, issuedAt, nonce })) {
    return { ok: false, reason: 'owner proof message does not match the request' };
  }

  const issuedAtMs = Date.parse(issuedAt);
  if (!Number.isFinite(issuedAtMs) || new Date(issuedAtMs).toISOString() !== issuedAt) {
    return { ok: false, reason: 'owner proof message does not match the request' };
  }
  if (issuedAtMs < now - IMPORT_REQUEST_MAX_AGE_MS) {
    return { ok: false, reason: 'owner proof expired' };
  }
  if (issuedAtMs > now + IMPORT_REQUEST_MAX_CLOCK_SKEW_MS) {
    return { ok: false, reason: 'owner proof issued in the future' };
  }

  // Same order as the provider's import submit: raw signature first, then ADR-36 (Keplr).
  const valid =
    (await verifySignature(p.message, p.publicKey, p.signature, 'hex')) ||
    (await verifyAdr36Signature(p.message, expected.owner, p.publicKey, p.signature));
  if (!valid) {
    return { ok: false, reason: 'owner proof signature is invalid' };
  }
  return { ok: true };
}
