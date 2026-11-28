/**
 * Hook inputs as Claude Code 2.1.332 really sends them (captured 2026-11-28 from a `-p` session that ran one Bash
 * call and one subagent; ids and paths replaced). Not part of the build. What the capture showed and the docs do not
 * promise: SessionStart carries no `model`; `effort` and `CLAUDE_EFFORT` exist on tool events, SubagentStop and Stop
 * but not on SessionStart, UserPromptSubmit or SessionEnd; events inside a subagent carry `agent_id` and
 * `agent_type`; the subagent tool is named `Agent`.
 *
 * The two Notification inputs are not from that capture (a `-p` session shows no dialog): they follow the fields
 * Claude Code documents for the event.
 */
const SESSION = '81f3ba7b-0d58-4524-8c7d-ecb3f07aa622'
const PROMPT_ID = 'fc89b801-19fe-4b0c-a9e4-dcbce33b0c5c'
const AGENT = 'a83584e0b6be9177c'

/** The inputs for a repo at `cwd`; `transcript` is the session's transcript path. */
export function hookInputs(cwd: string, transcript = `${cwd}/transcript.jsonl`) {
  const common = { session_id: SESSION, transcript_path: transcript, cwd }
  const turn = { ...common, prompt_id: PROMPT_ID, permission_mode: 'default' }
  const tool = { ...turn, effort: { level: 'medium' } }
  const inAgent = { agent_id: AGENT, agent_type: 'general-purpose' }
  return {
    sessionStart: { ...common, hook_event_name: 'SessionStart', source: 'startup' },
    userPromptSubmit: {
      ...turn,
      hook_event_name: 'UserPromptSubmit',
      prompt: 'Do exactly these three things then stop: 1) run the Bash command: echo hi',
    },
    preToolUseBash: {
      ...tool,
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'echo hi', description: 'Echo hi' },
      tool_use_id: 'toolu_01K8NdmGLFL3jjGPr28jFMQz',
    },
    preToolUseAgent: {
      ...tool,
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_input: {
        description: 'Echo sub and reply',
        prompt: 'run the Bash command: echo sub, then reply ok',
        subagent_type: 'general-purpose',
        run_in_background: false,
      },
      tool_use_id: 'toolu_01KTjNJL4ezExVnnsRSbdN7R',
    },
    subagentStart: { ...common, prompt_id: PROMPT_ID, ...inAgent, hook_event_name: 'SubagentStart' },
    preToolUseInSubagent: {
      ...turn,
      ...inAgent,
      effort: { level: 'medium' },
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'echo sub', description: 'Echo sub' },
      tool_use_id: 'toolu_01CrC5SHdk18tPKNGs8WLseU',
    },
    subagentStop: {
      ...turn,
      ...inAgent,
      effort: { level: 'medium' },
      hook_event_name: 'SubagentStop',
      stop_hook_active: false,
      agent_transcript_path: `${cwd}/subagents/agent-${AGENT}.jsonl`,
      last_assistant_message: 'ok\n\nThe Bash command `echo sub` ran and printed `sub`.',
      background_tasks: [],
      session_crons: [],
    },
    stop: {
      ...tool,
      hook_event_name: 'Stop',
      stop_hook_active: false,
      last_assistant_message: 'done',
      background_tasks: [],
      session_crons: [],
    },
    sessionEnd: { ...common, prompt_id: PROMPT_ID, hook_event_name: 'SessionEnd', reason: 'other' },
    notificationPermission: {
      ...common,
      hook_event_name: 'Notification',
      message: 'Claude needs your permission to use Bash',
      title: 'Permission needed',
      notification_type: 'permission_prompt',
    },
    notificationIdle: {
      ...common,
      hook_event_name: 'Notification',
      message: 'Claude is waiting for your input',
      notification_type: 'idle_prompt',
    },
  }
}

export const HOOK_SESSION = SESSION
export const HOOK_AGENT = AGENT

/**
 * Transcript lines in the shape of the same capture: assistant lines carry `message.model`, and lines of other
 * types (attachments, request records, the cost summary) follow the last one.
 */
export function transcriptLines(model: string, opts: { sidechain?: boolean } = {}): string[] {
  const assistant = (id: string) =>
    JSON.stringify({
      parentUuid: null,
      isSidechain: opts.sidechain === true,
      message: { model, id, type: 'message', role: 'assistant', content: [{ type: 'text', text: 'done' }] },
      requestId: 'req_1',
      requestedModel: model,
      type: 'assistant',
      uuid: id,
      effort: 'medium',
    })
  return [
    JSON.stringify({ type: 'user', isSidechain: false, message: { role: 'user', content: 'model: please' } }),
    assistant('msg_1'),
    JSON.stringify({ type: 'attachment', isSidechain: false, attachment: { type: 'hook_success' } }),
    assistant('msg_2'),
    JSON.stringify({ type: 'system', subtype: 'stop_hook_summary', hookCount: 1 }),
    JSON.stringify({ type: 'last-prompt', lastPrompt: 'say "model"', sessionId: SESSION }),
    JSON.stringify({ type: 'cost-state', sessionId: SESSION, modelUsage: { [model]: { inputTokens: 2 } } }),
  ]
}
