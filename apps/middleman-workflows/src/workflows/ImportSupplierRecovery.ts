import { proxyActivities, log, patched } from '@temporalio/workflow'
import type { importSupplierRecoveryActivities } from '@/activities/importSupplierRecovery'

/**
 * Closes, without asking the provider, the submitted attempts that cannot be recovered (no nonce, or
 * older than SUBMITTED_ATTEMPT_MAX_AGE_MS). A run recorded before this patch replays the old loop.
 * REMOVAL: one release after it ships.
 */
const PATCH_CLOSE_UNRECOVERABLE = 'import-recovery-close-unrecoverable'

// A submitted attempt the provider has not settled within this window is closed as failed.
const SUBMITTED_ATTEMPT_MAX_AGE_MS = 24 * 60 * 60 * 1000

/**
 * The attempt's submit time (or creation time when it has none) in ms, or NaN when neither is set.
 * Activity results reach the workflow as JSON, so the dates arrive as ISO strings.
 */
function attemptSubmittedAtMs(attempt: { submittedAt: Date | string | null; createdAt: Date | string | null }): number {
  const at = attempt.submittedAt ?? attempt.createdAt
  return at === null ? NaN : new Date(at).getTime()
}

/**
 * ImportSupplierRecovery workflow runs periodically to recover from failed imports.
 *
 * This workflow handles cases where:
 * - The submit request was sent to the provider but the response was lost
 * - Network issues occurred after the provider completed the import
 * - The middleman process crashed before saving the imported suppliers
 *
 * It checks with the provider for the status of submitted attempts and
 * completes the import on the middleman side if needed.
 */
export async function ImportSupplierRecovery() {
  const {
    listPendingSubmittedAttempts,
    checkProviderImportStatus,
    saveImportedSuppliers,
    markAttemptCompleted,
    markAttemptFailed,
  } = proxyActivities<ReturnType<typeof importSupplierRecoveryActivities>>({
    startToCloseTimeout: '30s',
    retry: {
      maximumAttempts: 3,
    },
  })

  log.info('Starting ImportSupplierRecovery workflow')

  // Get attempts that were submitted but not completed
  const pendingAttempts = await listPendingSubmittedAttempts()

  if (pendingAttempts.length === 0) {
    log.info('No pending submitted attempts to recover')
    return { recovered: 0, failed: 0 }
  }

  log.info(`Found ${pendingAttempts.length} pending submitted attempt(s) to check`)

  let recovered = 0
  let failed = 0

  const closeUnrecoverable = patched(PATCH_CLOSE_UNRECOVERABLE)

  for (const attempt of pendingAttempts) {
    // Without a nonce the provider would answer its latest request for the owner, which may not be
    // this attempt's: such an attempt cannot be recovered.
    if (closeUnrecoverable && !attempt.nonce) {
      log.warn(`Import attempt ${attempt.id} has no nonce, marking it failed`, { attemptId: attempt.id })
      try {
        await markAttemptFailed(attempt.id, 'The import attempt has no provider request to recover')
        failed++
      } catch (error) {
        log.error(`Error marking import attempt ${attempt.id} failed`, { error: (error as Error).message })
      }
      continue
    }

    // Date.now() is deterministic in the workflow sandbox (the current workflow task's time).
    const submittedAtMs = attemptSubmittedAtMs(attempt)
    if (closeUnrecoverable && !(Date.now() - submittedAtMs <= SUBMITTED_ATTEMPT_MAX_AGE_MS)) {
      log.warn(`Import attempt ${attempt.id} was not settled in time, marking it failed`, { attemptId: attempt.id })
      try {
        await markAttemptFailed(attempt.id, 'The import was not completed in time')
        failed++
      } catch (error) {
        log.error(`Error marking import attempt ${attempt.id} failed`, { error: (error as Error).message })
      }
      continue
    }

    try {
      log.info(`Checking import status for attempt ${attempt.id}`, {
        attemptId: attempt.id,
        providerIdentity: attempt.providerIdentity,
        ownerAddress: attempt.ownerAddress,
      })

      // Check with provider if import was completed
      const status = await checkProviderImportStatus(
        attempt.providerIdentity,
        attempt.ownerAddress,
        attempt.nonce || undefined,
      )

      if (status.status === 'completed' && status.importedSupplierAddresses) {
        log.info(`Provider confirmed import completed for attempt ${attempt.id}`, {
          importedCount: status.importedSupplierAddresses.length,
        })

        // Provider completed, save to middleman DB
        await saveImportedSuppliers(
          attempt.id,
          status.importedSupplierAddresses,
          attempt.providerIdentity,
        )

        await markAttemptCompleted(attempt.id, status.importedSupplierAddresses)

        log.info(`Successfully recovered import for attempt ${attempt.id}`)
        recovered++
      } else if (status.status === 'expired' || status.status === 'failed') {
        log.warn(`Import attempt ${attempt.id} has status: ${status.status}`, {
          errorMessage: status.errorMessage,
        })

        await markAttemptFailed(
          attempt.id,
          status.errorMessage || `Import ${status.status} on provider`,
        )
        failed++
      } else if (status.status === 'pending') {
        // Still pending on provider side, leave it for next run
        log.info(`Import attempt ${attempt.id} is still pending on provider`)
      } else {
        log.warn(`Unknown status for attempt ${attempt.id}: ${status.status}`)
      }
    } catch (error) {
      const { message } = error as Error
      log.error(`Error checking import status for attempt ${attempt.id}`, {
        error: message,
      })
      // Don't mark as failed - it might be a transient error, will retry next run
    }
  }

  log.info('ImportSupplierRecovery workflow completed', { recovered, failed })

  return { recovered, failed }
}
