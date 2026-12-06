import fs from 'node:fs'
import path from 'node:path'
import { ACTION_ROLES } from './roles'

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

describe('provider action roles manifest', () => {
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

  it('has the audited number of actions (102), of which only the two public reads are public', () => {
    const entries = Object.values(ACTION_ROLES).flatMap((roles) => Object.entries(roles))
    expect(entries).toHaveLength(102)
    expect(entries.filter(([, role]) => role === 'public').map(([name]) => name).sort()).toEqual([
      'GetAppName',
      'GetPublicApplicationSettings',
    ])
  })
})
