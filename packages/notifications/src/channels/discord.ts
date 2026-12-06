import { getLogger } from '@igniter/logger'
import type { DiscordConfig, NotificationChannel, NotificationMessage } from '../types'
import { assertSafeUrl } from '../egressGuard'
import { ChannelDeliveryError, categorizeHttpStatus } from '../channelError'
import { isDiscordWebhookUrl } from '../validation'

const logger = getLogger()

export class DiscordChannel implements NotificationChannel {
  name = 'discord'
  private webhookUrl: string

  constructor(config: DiscordConfig) {
    this.webhookUrl = config.webhookUrl
  }

  async send(message: NotificationMessage): Promise<void> {
    // A stored config may predate the schema's Discord-only rule, so the rule is checked here too.
    if (!isDiscordWebhookUrl(this.webhookUrl)) {
      throw new ChannelDeliveryError('discord', 'blocked')
    }
    // SSRF guard: refuse internal/private destinations before connecting.
    await assertSafeUrl(this.webhookUrl)

    const payload = message.discord
      ? { embeds: message.discord.embeds }
      : { embeds: [{ title: message.title, description: message.body }] }

    let response: Response
    try {
      response = await fetch(this.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(10_000),
        // Never follow a redirect: the egress guard checked only this URL, so a
        // 3xx could steer the request at an internal host. A redirect is a failure.
        redirect: 'manual',
      })
    } catch (err) {
      // Don't reflect the transport error (host/port/connect detail) to callers.
      logger.error('Discord webhook request failed', { err })
      throw new ChannelDeliveryError('discord', 'transient')
    }

    if (response.status >= 300 && response.status < 400) {
      logger.error('Discord webhook redirected, not followed', { status: response.status })
      throw new ChannelDeliveryError('discord', 'invalid_request', { statusCode: response.status })
    }

    if (!response.ok) {
      const text = await response.text()
      // Log status+body server-side; surface only the status CLASS (not the
      // body) so a caller can distinguish a bad/revoked webhook from a transient
      // failure without the response becoming a read oracle for probed endpoints.
      logger.error('Discord webhook failed', { status: response.status, body: text })
      throw new ChannelDeliveryError('discord', categorizeHttpStatus(response.status), {
        statusCode: response.status,
      })
    }
  }
}
