jest.mock('server-only', () => ({}))

// Only the session is mocked on the auth side: the real requireAuth/requireAdmin run.
const auth = jest.fn()
jest.mock('@/auth', () => ({ auth: () => auth() }))

const dalMocks = {
  listChannels: jest.fn(),
  getChannel: jest.fn(),
  insertChannel: jest.fn(),
  updateChannel: jest.fn(),
  deleteChannel: jest.fn(),
  listNotificationEvents: jest.fn(),
  getNotificationEvent: jest.fn(),
  listUnviewedNotificationEvents: jest.fn(),
  countUnviewedNotificationEvents: jest.fn(),
  markNotificationEventsViewed: jest.fn(),
  markAllNotificationEventsViewed: jest.fn(),
}
jest.mock('@/lib/dal/notificationChannels', () =>
  Object.fromEntries(
    Object.keys(dalMocks).map((name) => [name, (...args: unknown[]) => dalMocks[name as keyof typeof dalMocks](...args)]),
  ),
)

// The transports: any send would be an outbound request.
const discordSend = jest.fn()
const telegramSend = jest.fn()
const emailSend = jest.fn()
jest.mock('@igniter/notifications', () => ({
  ...jest.requireActual('@igniter/notifications'),
  DiscordChannel: jest.fn().mockImplementation(() => ({ send: discordSend })),
  TelegramChannel: jest.fn().mockImplementation(() => ({ send: telegramSend })),
  EmailChannel: jest.fn().mockImplementation(() => ({ send: emailSend })),
}))

import {
  CreateNotificationChannel,
  DeleteNotificationChannel,
  GetNotificationChannel,
  ListNotificationChannels,
  TestNotificationChannel,
  TestNotificationChannelConfig,
  UpdateNotificationChannel,
  CountUnviewedNotificationEvents,
  GetNotificationEvent,
  ListNotificationEvents,
  ListUnviewedNotificationEvents,
  MarkAllNotificationEventsViewed,
  MarkNotificationEventsViewed,
} from './NotificationChannels'
import { NotificationChannelType, UserRole } from '@igniter/db/middleman/enums'

const userSession = { user: { identity: 'pokt1user', role: UserRole.User } }
const ownerSession = { user: { identity: 'pokt1owner', role: UserRole.Owner } }

const DISCORD_CONFIG = { webhookUrl: 'https://discord.com/api/webhooks/1/abc' }
const storedChannel = { id: 3, name: 'mine', type: NotificationChannelType.Discord, config: DISCORD_CONFIG }

// Every channel-configuration action, called the way the UI calls it.
const CHANNEL_ACTIONS: Array<[string, () => Promise<{ success: boolean; error?: { message: string } }>]> = [
  ['ListNotificationChannels', () => ListNotificationChannels()],
  ['GetNotificationChannel', () => GetNotificationChannel(3)],
  [
    'CreateNotificationChannel',
    () => CreateNotificationChannel({ name: 'mine', type: NotificationChannelType.Discord, config: DISCORD_CONFIG }),
  ],
  ['UpdateNotificationChannel', () => UpdateNotificationChannel(3, { config: DISCORD_CONFIG })],
  ['DeleteNotificationChannel', () => DeleteNotificationChannel(3)],
  [
    'TestNotificationChannelConfig',
    () => TestNotificationChannelConfig({ type: NotificationChannelType.Discord, config: DISCORD_CONFIG, channelId: 3 }),
  ],
  ['TestNotificationChannel', () => TestNotificationChannel(3)],
]

beforeEach(() => {
  jest.clearAllMocks()
  for (const mock of Object.values(dalMocks)) mock.mockResolvedValue(undefined)
  dalMocks.listChannels.mockResolvedValue([])
  dalMocks.getChannel.mockResolvedValue(storedChannel)
  dalMocks.insertChannel.mockImplementation(async (v) => v)
  dalMocks.updateChannel.mockImplementation(async (_id, _user, v) => v)
  dalMocks.listNotificationEvents.mockResolvedValue({ items: [], total: 0 })
  dalMocks.getNotificationEvent.mockResolvedValue({ uuid: 'u1' })
  dalMocks.listUnviewedNotificationEvents.mockResolvedValue([])
  dalMocks.countUnviewedNotificationEvents.mockResolvedValue(0)
  discordSend.mockResolvedValue(undefined)
})

describe('notification channel configuration is owner-only', () => {
  it.each(CHANNEL_ACTIONS)('%s refuses a role user session before any read, write or send', async (_name, call) => {
    auth.mockResolvedValue(userSession)
    const result = await call()
    expect(result).toEqual({ success: false, error: { message: 'Unauthorized' } })
    for (const mock of Object.values(dalMocks)) expect(mock).not.toHaveBeenCalled()
    expect(discordSend).not.toHaveBeenCalled()
    expect(telegramSend).not.toHaveBeenCalled()
    expect(emailSend).not.toHaveBeenCalled()
  })

  it.each(CHANNEL_ACTIONS)('%s refuses a request without a session', async (_name, call) => {
    auth.mockResolvedValue(null)
    const result = await call()
    expect(result).toEqual({ success: false, error: { message: 'Not logged in' } })
    for (const mock of Object.values(dalMocks)) expect(mock).not.toHaveBeenCalled()
    expect(discordSend).not.toHaveBeenCalled()
  })

  it.each(CHANNEL_ACTIONS)('%s works for the owner', async (_name, call) => {
    auth.mockResolvedValue(ownerSession)
    const result = await call()
    expect(result.success).toBe(true)
  })

  it('scopes the owner channel writes to the owner identity', async () => {
    auth.mockResolvedValue(ownerSession)
    await CreateNotificationChannel({ name: 'mine', type: NotificationChannelType.Discord, config: DISCORD_CONFIG })
    expect(dalMocks.insertChannel).toHaveBeenCalledWith(expect.objectContaining({ createdBy: 'pokt1owner' }))
    await TestNotificationChannel(3)
    expect(dalMocks.getChannel).toHaveBeenCalledWith(3, 'pokt1owner')
    expect(discordSend).toHaveBeenCalledTimes(1)
  })

  it('refuses a non-Discord webhook url from the owner without sending', async () => {
    auth.mockResolvedValue(ownerSession)
    const result = await TestNotificationChannelConfig({
      type: NotificationChannelType.Discord,
      config: { webhookUrl: 'https://hooks.example.com/api/webhooks/1/abc' },
    })
    expect(result.success).toBe(false)
    expect(discordSend).not.toHaveBeenCalled()
  })
})

describe('notification history and the bell stay per-wallet for any logged-in user', () => {
  beforeEach(() => auth.mockResolvedValue(userSession))

  it('lists, reads, counts and marks the caller own events', async () => {
    await expect(ListNotificationEvents(0, 25)).resolves.toEqual(expect.objectContaining({ success: true }))
    expect(dalMocks.listNotificationEvents).toHaveBeenCalledWith('pokt1user', 0, 25, undefined)

    await expect(GetNotificationEvent('u1')).resolves.toEqual(expect.objectContaining({ success: true }))
    expect(dalMocks.getNotificationEvent).toHaveBeenCalledWith('u1', 'pokt1user')

    await expect(ListUnviewedNotificationEvents()).resolves.toEqual(expect.objectContaining({ success: true }))
    expect(dalMocks.listUnviewedNotificationEvents).toHaveBeenCalledWith('pokt1user')

    await expect(CountUnviewedNotificationEvents()).resolves.toEqual({ success: true, data: 0 })
    expect(dalMocks.countUnviewedNotificationEvents).toHaveBeenCalledWith('pokt1user')

    await expect(MarkNotificationEventsViewed([1, 2])).resolves.toEqual(expect.objectContaining({ success: true }))
    expect(dalMocks.markNotificationEventsViewed).toHaveBeenCalledWith([1, 2], 'pokt1user')

    await expect(MarkAllNotificationEventsViewed()).resolves.toEqual(expect.objectContaining({ success: true }))
    expect(dalMocks.markAllNotificationEventsViewed).toHaveBeenCalledWith('pokt1user')
  })
})
