import fs from 'node:fs'
import path from 'node:path'

jest.mock('server-only', () => ({}))

// Only the session is mocked on the auth side: the real requireAuth/requireAdmin run.
const auth = jest.fn()
jest.mock('@/auth', () => ({ auth: () => auth() }))

// Everything an action could reach past its auth check fails loudly and is recorded, so an owner
// action that does any work before refusing a user session is caught.
const touched = jest.fn()
const reached = (what: string) => {
  touched(what)
  throw new Error(`${what} reached before the role check`)
}
jest.mock('@/db', () => ({ getDb: () => reached('database'), getDbClient: () => reached('database') }))
jest.mock('@/lib/temporal', () => ({ getTemporalClient: () => reached('temporal') }))
jest.mock('@/lib/governance', () => ({ governance: { resolve: () => reached('governance') } }))
jest.mock('@igniter/ui/graphql/server', () => ({ getServerApolloClient: () => reached('indexer') }))
jest.mock('@/config/env', () => ({ env: { OWNER_IDENTITY: 'pokt1owner', APP_IDENTITY: 'ab', MINIMUM_STAKE_BUFFER: 0 } }))
jest.mock('next/cache', () => ({ revalidatePath: jest.fn(), unstable_cache: (fn: unknown) => fn }))
// url-join ships ESM only, which ts-jest does not transform; a minimal stand-in is enough here.
jest.mock('url-join', () => ({
  __esModule: true,
  default: (...parts: string[]) =>
    parts.map((p, i) => (i === 0 ? p.replace(/\/+$/, '') : p.replace(/^\/+/, ''))).join('/'),
}))
jest.mock('next/navigation', () => ({ redirect: jest.fn() }))
jest.mock('@/lib/logging/withLogging', () => ({
  runWithRequestContext: (fn: () => unknown) => fn(),
  withLogging: (fn: unknown) => fn,
}))

import { ACTION_ROLES } from './roles'
import { UserRole } from '@igniter/db/middleman/enums'

const ACTIONS_DIR = __dirname

function useServerFiles(): string[] {
  return fs
    .readdirSync(ACTIONS_DIR)
    .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f))
    .filter((f) => /^\s*['"]use server['"]/.test(fs.readFileSync(path.join(ACTIONS_DIR, f), 'utf8')))
    .sort()
}

// Every runtime export of a 'use server' file is a callable server action. Type-only exports
// (export type / export interface) are not.
function exportedNames(source: string): string[] {
  const names = new Set<string>()
  for (const m of source.matchAll(/^export\s+(?:async\s+)?(?:function\*?|const|let|var|class)\s+([A-Za-z0-9_$]+)/gm)) {
    names.add(m[1]!)
  }
  return [...names].sort()
}

describe('middleman action roles manifest', () => {
  const files = useServerFiles()

  it('covers exactly the use server files in this folder', () => {
    expect(Object.keys(ACTION_ROLES).sort()).toEqual(files)
  })

  it.each(files)('%s: every exported action has a role, and every role an action', (file) => {
    const source = fs.readFileSync(path.join(ACTIONS_DIR, file), 'utf8')
    // Re-exports and default exports would hide an action from the scan above.
    expect(source).not.toMatch(/^export\s+(\{|\*|default)/m)
    expect(exportedNames(source)).toEqual(Object.keys(ACTION_ROLES[file] ?? {}).sort())
  })

  it('has the audited number of actions (75)', () => {
    expect(Object.values(ACTION_ROLES).reduce((n, roles) => n + Object.keys(roles).length, 0)).toBe(75)
  })
})

// Called with no arguments: every owner action checks the role before it reads its input.
const ownerActions = Object.entries(ACTION_ROLES).flatMap(([file, roles]) =>
  Object.entries(roles)
    .filter(([, role]) => role === 'owner')
    .map(([name]) => [`${file} ${name}`, file, name] as const),
)

function isRefusal(outcome: { threw: unknown } | { returned: unknown }): boolean {
  const refused = (message: unknown) => message === 'Unauthorized' || message === 'Forbidden'
  if ('threw' in outcome) return outcome.threw instanceof Error && refused(outcome.threw.message)
  const r = outcome.returned as { success?: boolean; error?: unknown } | null
  if (!r || r.success !== false) return false
  return refused(typeof r.error === 'string' ? r.error : (r.error as { message?: unknown })?.message)
}

describe('owner actions refuse a role user session before doing anything', () => {
  const fetchMock = jest.fn(() => reached('fetch'))

  beforeEach(() => {
    jest.clearAllMocks()
    auth.mockResolvedValue({ user: { identity: 'pokt1user', role: UserRole.User } })
    global.fetch = fetchMock as unknown as typeof fetch
  })

  it.each(ownerActions)('%s', async (_label, file, name) => {
    const mod = (await import(`./${file.replace(/\.tsx?$/, '')}`)) as Record<string, (...args: unknown[]) => unknown>
    let outcome: { threw: unknown } | { returned: unknown }
    try {
      outcome = { returned: await mod[name]!() }
    } catch (threw) {
      outcome = { threw }
    }
    expect(touched).not.toHaveBeenCalled()
    expect(isRefusal(outcome)).toBe(true)
  })
})
