import {
  notificationChannelsTable,
  notificationEventsTable,
} from '@igniter/db/middleman/schema'
import type {
  NotificationChannel,
  InsertNotificationEvent,
} from '@igniter/db/middleman/schema'
import { and, eq, inArray, ne } from 'drizzle-orm'
import { UserRole } from '@igniter/db/middleman/enums'
import type { Logger } from '@igniter/logger'
import type { DBClient } from '@igniter/db/connection'
import * as schema from '@igniter/db/middleman/schema'

export default class Notifications {
  logger: Logger
  dbClient: DBClient<typeof schema>

  constructor(dbClient: DBClient<typeof schema>, logger: Logger) {
    this.logger = logger
    this.dbClient = dbClient
  }

  // Enabled channels owned by one wallet — the per-user delivery set. The
  // caller filters further by the channel's per-event notificationFlags.
  async loadEnabledChannelsForOwner(ownerIdentity: string): Promise<NotificationChannel[]> {
    return this.dbClient.db
      .select()
      .from(notificationChannelsTable)
      .where(
        and(
          eq(notificationChannelsTable.createdBy, ownerIdentity),
          eq(notificationChannelsTable.enabled, true),
        ),
      )
  }

  // Deletes every channel created by a role-User wallet (channel configuration is owner-only, so
  // such rows are never delivered to). Only User rows: a previous owner's channels are left as they
  // are, so moving OWNER_IDENTITY and back does not remove the owner's alerts. The current owner is
  // excluded too, since its row only becomes Owner at its next login. Nothing references a channel
  // row. Idempotent; returns how many rows it deleted.
  async deleteUserRoleChannels(ownerIdentity: string): Promise<number> {
    const deleted = await this.dbClient.db
      .delete(notificationChannelsTable)
      .where(
        and(
          ne(notificationChannelsTable.createdBy, ownerIdentity),
          inArray(
            notificationChannelsTable.createdBy,
            this.dbClient.db
              .select({ identity: schema.usersTable.identity })
              .from(schema.usersTable)
              .where(eq(schema.usersTable.role, UserRole.User)),
          ),
        ),
      )
      .returning({ id: notificationChannelsTable.id })
    return deleted.length
  }

  async insertEvent(data: InsertNotificationEvent): Promise<void> {
    await this.dbClient.db.insert(notificationEventsTable).values(data)
  }
}
