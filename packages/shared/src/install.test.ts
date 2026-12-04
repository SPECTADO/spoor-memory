import { describe, expect, it } from 'vitest'
import { REPORT_HOOK_EVENTS, REPORT_TOOL_MATCHER, settingsJsonBlock } from './install.js'

const values = { server: 'https://spoor.example.com', slug: 'acme', version: '0.7.5' }
type Group = {
  matcher?: string
  hooks: { type: string; async?: boolean; timeout: number; command: string }[]
}
const hooksOf = (opts?: { recall?: boolean }) =>
  settingsJsonBlock(values, opts).hooks as Record<string, Group[]>
const REPORT = 'command -v spoor >/dev/null 2>&1 && exec spoor hook report || exit 0'
const RECALL = 'command -v spoor >/dev/null 2>&1 && exec spoor hook user-prompt-submit || exit 0'

describe('settingsJsonBlock', () => {
  it('renders only hook events every Claude Code knows', () => {
    expect(Object.keys(hooksOf()).sort()).toEqual([
      'Notification',
      'PostToolUse',
      'PostToolUseFailure',
      'PreToolUse',
      'SessionEnd',
      'SessionStart',
      'Stop',
      'SubagentStart',
      'SubagentStop',
      'UserPromptSubmit',
    ])
    for (const name of ['UserPromptExpansion', 'PostModelSwitch'])
      expect(hooksOf({ recall: true })[name]).toBeUndefined()
  })

  it('reports through async handlers without a matcher; SessionEnd waits for its handler', () => {
    const h = hooksOf()
    for (const event of ['UserPromptSubmit', 'PreToolUse', 'SubagentStart', 'SubagentStop', 'Notification'])
      expect(h[event], event).toEqual([
        { hooks: [{ type: 'command', async: true, timeout: 5, command: REPORT }] },
      ])
    expect(h.SessionEnd).toEqual([{ hooks: [{ type: 'command', timeout: 3, command: REPORT }] }])
    expect(REPORT_HOOK_EVENTS.every((e) => h[e]?.some((g) => g.hooks[0]?.command === REPORT))).toBe(true)
    // the hooks that print for the agent stay synchronous
    for (const event of ['SessionStart', 'Stop'])
      expect(h[event]?.[0]?.hooks[0]?.async, event).toBeUndefined()
    expect(h.PostToolUse?.[0]?.hooks[0]?.async).toBeUndefined()
  })

  it('0.11: the end of an Agent call or Spoor call is reported by a matcher-limited async group', () => {
    const h = hooksOf()
    const group = {
      matcher: REPORT_TOOL_MATCHER,
      hooks: [{ type: 'command', async: true, timeout: 5, command: REPORT }],
    }
    expect(h.PostToolUse?.[1]).toEqual(group)
    expect(h.PostToolUseFailure).toEqual([group])
    // the harness reads a matcher with a character outside [A-Za-z0-9_- ,|] as an UNANCHORED regex: test it so
    expect(/[^A-Za-z0-9_\- ,|]/.test(REPORT_TOOL_MATCHER)).toBe(true)
    const re = new RegExp(REPORT_TOOL_MATCHER)
    for (const name of ['Agent', 'mcp__spoor__spoor_search', 'mcp__plugin_spoor_spoor__spoor_get'])
      expect(re.test(name), name).toBe(true)
    for (const name of [
      'Bash',
      'Read',
      'Task',
      'mcp__cap__ping',
      'mcp__other__spoor_search',
      'mcp__x__RunAgent',
      'AgentTeam',
      'SubAgent',
      'xmcp__spoor__spoor_get',
    ])
      expect(re.test(name), name).toBe(false)
  })

  it('UserPromptSubmit always holds the reporter; prompt recall follows it only when on', () => {
    const recall = { hooks: [{ type: 'command', timeout: 5, command: RECALL }] }
    const report = { hooks: [{ type: 'command', async: true, timeout: 5, command: REPORT }] }
    expect(hooksOf({ recall: true }).UserPromptSubmit).toEqual([report, recall])
    expect(hooksOf({ recall: false }).UserPromptSubmit).toEqual([report])
    expect(hooksOf().UserPromptSubmit).toEqual([report])
  })
})
