import { NextResponse } from 'next/server'
import { z } from 'zod'
import { ensureApplicationIsBootstrapped, validateRequestSignature, truncateIdentity } from '@/lib/utils/routes'
import { APIResponse } from '@/lib/models/response'
import { REQUEST_IDENTITY_HEADER } from '@igniter/commons/constants'
import {
  cancelPendingRequests,
  createImportRequest,
  findSuppliersByOwner,
} from '@/lib/dal/importSupplierRequests'
import { isAddressGroupOpenTo } from '@/lib/utils/addressGroups'
import { getLogger } from '@igniter/logger'
import { withLogging } from '@/lib/logging/withLogging'
import { getApplicationSettings } from '@/lib/dal/applicationSettings'
import { verifyImportOwnerProof } from '@igniter/commons/importOwnerProof'

const log = getLogger(['provider', 'import-suppliers'])

const importSuppliersRequestSchema = z.object({
  ownerAddress: z.string().min(1, 'ownerAddress is required'),
  excludeAddresses: z.array(z.string()).optional().default([]),
  // The logged-in identity on the middleman that asks for the import, and, when it is not the
  // owner address, the owner wallet's signature of the import request message.
  requester: z.string().min(1).optional(),
  ownerProof: z.object({
    message: z.string(),
    publicKey: z.string(),
    signature: z.string(),
  }).optional(),
})

type ImportSuppliersRequestPayload = z.infer<typeof importSuppliersRequestSchema>

interface ImportSuppliersRequestResponse {
  nonce: string
  matchingSuppliers: number
  expiresAt: string
}

export async function OPTIONS() {
  return NextResponse.json(
    {},
    {
      status: 200,
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      },
    },
  )
}

export const POST = withLogging(async (
  request: Request,
): Promise<NextResponse<APIResponse<ImportSuppliersRequestResponse | null>>> => {
  try {
    const isBootstrappedResponse = await ensureApplicationIsBootstrapped()
    if (isBootstrappedResponse instanceof NextResponse) {
      return isBootstrappedResponse
    }

    const delegatorIdentity = request.headers.get(REQUEST_IDENTITY_HEADER)
    if (!delegatorIdentity) {
      return NextResponse.json(
        {
          error: `Invalid request. Delegator identity was not provided. ${REQUEST_IDENTITY_HEADER} is required.`,
        },
        { status: 400 },
      )
    }

    const signatureValidationResponse =
      await validateRequestSignature<ImportSuppliersRequestPayload>(request)

    if (signatureValidationResponse instanceof NextResponse) {
      return signatureValidationResponse
    }

    // Validate request payload with Zod schema
    const parseResult = importSuppliersRequestSchema.safeParse(signatureValidationResponse.data)
    if (!parseResult.success) {
      log.debug('import suppliers request payload failed validation', { identity: truncateIdentity(delegatorIdentity), issues: parseResult.error.flatten() })
      return NextResponse.json(
        {
          error: `Invalid request: ${parseResult.error.errors.map((e) => e.message).join(', ')}`,
        },
        { status: 400 },
      )
    }

    const data = parseResult.data

    // The owner proof is checked before anything is cancelled or created: a request for someone
    // else's owner address must not replace that owner's pending request.
    if (data.requester === undefined) {
      // LEGACY TRANSITION: a middleman older than v0.24.0 sends no requester. Accepted as before
      // for now; turn this branch into a 403 once every middleman sends it.
      log.warn('import suppliers request without requester (legacy middleman)', { ownerAddress: data.ownerAddress, identity: truncateIdentity(delegatorIdentity) })
    } else if (data.requester !== data.ownerAddress) {
      const settings = await getApplicationSettings()
      const proof = await verifyImportOwnerProof(data.ownerProof, {
        owner: data.ownerAddress,
        provider: settings.appIdentity,
        middleman: delegatorIdentity,
        requester: data.requester,
      })
      if (!proof.ok) {
        log.info('import suppliers request rejected', { ownerAddress: data.ownerAddress, identity: truncateIdentity(delegatorIdentity), reason: proof.reason })
        return NextResponse.json(
          { error: 'The owner address did not sign this import request.' },
          { status: 403 },
        )
      }
    }

    // Cancel any existing pending requests for this owner+delegator
    const cancelledCount = await cancelPendingRequests(
      data.ownerAddress,
      delegatorIdentity,
    )

    // Find unassigned staked suppliers for this owner, excluding already-imported addresses
    // Same group rule as submit, so the count offered here is what submit imports.
    const matchingSuppliers = (await findSuppliersByOwner(
      data.ownerAddress,
      delegatorIdentity,
      data.excludeAddresses,
    )).filter((s) => !s.addressGroup || isAddressGroupOpenTo(s.addressGroup, data.ownerAddress))

    if (matchingSuppliers.length === 0) {
      log.info('import suppliers request rejected', { ownerAddress: data.ownerAddress, identity: truncateIdentity(delegatorIdentity), cancelledCount, reason: 'no staked suppliers found' })
      return NextResponse.json(
        {
          error:
            'No staked suppliers found for this owner address.',
        },
        { status: 404 },
      )
    }

    // Create new import request
    const matchingAddresses = matchingSuppliers.map((s) => s.address)
    const importRequest = await createImportRequest(
      data.ownerAddress,
      delegatorIdentity,
      matchingAddresses,
    )

    log.info('import suppliers request created', { attemptId: importRequest.id, ownerAddress: data.ownerAddress, identity: truncateIdentity(delegatorIdentity), addressCount: matchingSuppliers.length, cancelledCount })

    return NextResponse.json(
      {
        data: {
          nonce: importRequest.nonce,
          matchingSuppliers: matchingSuppliers.length,
          expiresAt: importRequest.expiresAt.toISOString(),
        },
      },
      { status: 200 },
    )
  } catch (e) {
    log.error('import suppliers request failed', { error: e })
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 })
  }
})
