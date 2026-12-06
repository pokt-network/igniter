import type { Logger } from '@igniter/logger'
import type DAL from '@/lib/dal/DAL'
import { ownerIdentity } from '@/config/ownerIdentity'

// Notification channels are configured by the owner only. Channels created by role-User wallets
// are deleted on every start (idempotent): dispatch already skips them, and this removes them from
// the data too. A previous owner's channels are not touched (see Notifications.deleteUserRoleChannels).
// Reads OWNER_IDENTITY here first, so an invalid value stops the worker at startup.
export async function deleteUserRoleChannels(
  dal: DAL,
  logger: Pick<Logger, 'info' | 'warn' | 'error'>,
  source: NodeJS.ProcessEnv = process.env,
) {
  const owner = ownerIdentity(source)
  if (!owner) {
    logger.warn('OWNER_IDENTITY is not set: notification channels are not delivered to, and none are deleted')
    return
  }
  try {
    const deleted = await dal.notifications.deleteUserRoleChannels(owner)
    logger.info('Deleted notification channels created by role-User wallets', { deleted })
  } catch (error) {
    // Not fatal: dispatch skips these channels regardless.
    logger.error('Failed to delete notification channels created by role-User wallets', { error })
  }
}
