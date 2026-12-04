/**
 * The repo integration blocks (cli-and-hooks.md section 7): `.mcp.json`, `.claude/settings.json` and the `.gitignore`
 * lines. The server renders them into install.md / install.json, and `spoor init` renders the same blocks itself from
 * its own `SPOOR_URL`, the project slug and the server's version, so a compromised server (or a man in the middle of a
 * plain-http connection) cannot make `init` write other MCP servers, hook commands, permissions or ignore lines into
 * committed files (review-log-phase5 S4). Every value is checked against a strict pattern before it is rendered.
 */

export interface InstallBlockValues {
  /** Origin, e.g. `https://spoor.example.com` (no trailing slash, no path). */
  server: string
  slug: string
  /** The server's version: the CLI version the SessionStart `npx` fallback pins. */
  version: string
}

export const INSTALL_ORIGIN_RE = /^https?:\/\/(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/
export const INSTALL_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/
export const INSTALL_VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/

/** Throws on a value that is not safe to render. */
export function checkInstallBlockValues<T extends InstallBlockValues>(v: T): T {
  if (!INSTALL_ORIGIN_RE.test(v.server)) throw new Error('install template: server must be an http(s) origin')
  if (!INSTALL_SLUG_RE.test(v.slug)) throw new Error('install template: invalid project slug')
  if (!INSTALL_VERSION_RE.test(v.version)) throw new Error('install template: invalid version')
  return v
}

/**
 * A version published to npm: `x.y.z` or `x.y.z-pre`, never the `0.0.0` of a source build. Only such a version gets
 * the SessionStart `npx` fallback; a development server renders `exit 0` instead, so a session start never asks the
 * public registry for a version that was never published (review-log-phase5 A1).
 */
export function isReleaseVersion(version: string): boolean {
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/.test(version) && !/^0\.0\.0(?:-|$)/.test(version)
}

/** The hook command: the CLI on PATH, else the fallback. */
export const spoorHookCommand = (sub: string, fallback: string) =>
  `command -v spoor >/dev/null 2>&1 && exec spoor hook ${sub} || ${fallback}`

/** cli-and-hooks.md section 7.1: the `.mcp.json` block. Only the token is a variable. */
export function mcpJsonBlock(v: InstallBlockValues) {
  const { server, slug } = checkInstallBlockValues(v)
  return {
    mcpServers: {
      spoor: {
        type: 'http',
        url: `${server}/p/${slug}/mcp`,
        // biome-ignore lint/suspicious/noTemplateCurlyInString: Claude Code expands ${SPOOR_TOKEN}, not JS
        headers: { Authorization: 'Bearer ${SPOOR_TOKEN}' },
        alwaysLoad: true,
      },
    },
  }
}

/** The UserPromptSubmit entry of prompt recall (ADR-0037); `spoor init` writes it only for a project that turned it on. */
export const recallHookGroup = () => ({
  hooks: [{ type: 'command', timeout: 5, command: spoorHookCommand('user-prompt-submit', 'exit 0') }],
})

/**
 * A live-session reporter entry (`spoor hook report`, cli-and-hooks.md section 5.5). `async`: Claude Code does not
 * wait for it, so a tool call is never held up. Only event names every supported Claude Code knows are rendered,
 * because the file is committed and shared.
 */
export const reportHookGroup = () => ({
  hooks: [{ type: 'command', async: true, timeout: 5, command: spoorHookCommand('report', 'exit 0') }],
})

/**
 * 0.11: the PostToolUse and PostToolUseFailure reporter entry. The matcher limits it to the `Agent` tool and the Spoor
 * MCP tools (also the plugin form `mcp__plugin_<plugin>_spoor__*`), so every other tool call starts no extra process.
 * Claude Code reads a matcher with any character outside `[A-Za-z0-9_- ,|]` as an unanchored JavaScript regex
 * (docs/research/claude-code-harness.md), so it is anchored here: `^Agent$` and not every tool whose name contains it.
 */
export const REPORT_TOOL_MATCHER = '^(?:Agent|mcp__(?:plugin_.*_)?spoor__.*)$'
export const reportToolEndHookGroup = () => ({ matcher: REPORT_TOOL_MATCHER, ...reportHookGroup() })

/** The SessionEnd reporter entry: not `async`, because a `-p` session kills async hooks when it tears down. */
export const reportEndHookGroup = () => ({
  hooks: [{ type: 'command', timeout: 3, command: spoorHookCommand('report', 'exit 0') }],
})

/** The hook events whose groups run `spoor hook report`. */
export const REPORT_HOOK_EVENTS = [
  'UserPromptSubmit',
  'PreToolUse',
  'SubagentStart',
  'SubagentStop',
  'PostToolUse',
  'PostToolUseFailure',
  'Notification',
  'SessionEnd',
] as const

/**
 * cli-and-hooks.md section 7.2: the `.claude/settings.json` block (merged by `spoor init`). UserPromptSubmit always
 * holds the reporter; `recall: true` adds the prompt-recall hook after it, and without it the merge removes an older
 * recall entry (the merge replaces every Spoor handler of a rendered event).
 */
export function settingsJsonBlock(v: InstallBlockValues, opts: { recall?: boolean } = {}) {
  const { version } = checkInstallBlockValues(v)
  const sessionFallback = isReleaseVersion(version)
    ? `exec npx --yes --prefer-offline spoor-memory@${version} hook session-start`
    : 'exit 0'
  return {
    permissions: { allow: ['mcp__spoor'] },
    hooks: {
      SessionStart: [
        {
          hooks: [
            { type: 'command', timeout: 15, command: spoorHookCommand('session-start', sessionFallback) },
          ],
        },
      ],
      PostToolUse: [
        {
          matcher: 'Write|Edit',
          hooks: [{ type: 'command', timeout: 10, command: spoorHookCommand('post-tool-use', 'exit 0') }],
        },
        // 0.11: the end of an Agent call or Spoor call, for the live timeline (async, matcher-limited)
        reportToolEndHookGroup(),
      ],
      PostToolUseFailure: [reportToolEndHookGroup()],
      Stop: [{ hooks: [{ type: 'command', timeout: 15, command: spoorHookCommand('stop', 'exit 0') }] }],
      UserPromptSubmit: [reportHookGroup(), ...(opts.recall ? [recallHookGroup()] : [])],
      PreToolUse: [reportHookGroup()],
      // 0.11: a sub-agent started (its type and id; the model comes from the Agent call's result or its transcript)
      SubagentStart: [reportHookGroup()],
      SubagentStop: [reportHookGroup()],
      // a permission dialog or the idle prompt: the session waits for the user, which no other hook says
      Notification: [reportHookGroup()],
      SessionEnd: [reportEndHookGroup()],
    },
  }
}

/** cli-and-hooks.md section 7.4. */
export const INSTALL_GITIGNORE_LINES = ['.claude/settings.local.json', '.spoor/'] as const
