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
const PROMPT_ID = '00000000-0000-4000-8000-000000000001'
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
      tool_use_id: 'toolu_01Bash00000000000000000',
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
      tool_use_id: 'toolu_01Agent0000000000000000',
    },
    subagentStart: { ...common, prompt_id: PROMPT_ID, ...inAgent, hook_event_name: 'SubagentStart' },
    preToolUseInSubagent: {
      ...turn,
      ...inAgent,
      effort: { level: 'medium' },
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'echo sub', description: 'Echo sub' },
      tool_use_id: 'toolu_01InAgent00000000000000',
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

/**
 * Hook inputs of the v0.11 timeline design, as Claude Code 2.1.336 really sends them (captured 2026-12-04 from four
 * `-p` runs on haiku: foreground agents with and without `model`, a background agent, a nested agent, an MCP tool
 * call, a failing Bash call, a background Bash task and a workflow; ids, paths and the usage block replaced or cut).
 * What the capture showed and the docs do not promise:
 *  - `PreToolUse` of the Agent tool comes BEFORE `SubagentStart`; `PostToolUse` of the Agent tool comes after
 *    `SubagentStop` (foreground) or right after `SubagentStart` (background, `isAsync`).
 *  - no hook carries the sub-agent's model: only the Agent `tool_response.resolvedModel` (a full id, also when the
 *    call named no model) and the `message.model` of the lines of `agent_transcript_path`.
 *  - hooks inside a sub-agent carry `agent_id` and `agent_type` of THAT agent; a nested agent has no parent id on
 *    its own events, the `PreToolUse` of the Agent call made inside the parent carries the parent's `agent_id`.
 *  - `duration_ms` is on every PostToolUse and PostToolUseFailure (the Agent tool too); an MCP `tool_response` is the
 *    bare content array; MCP events carry `mcp_server: { name, source }`.
 *  - `Stop` and `SubagentStop` list `background_tasks` that still run (types `subagent`, `shell`, `workflow`).
 *
 * Provenance: values are captured, ids/paths/session ids replaced and the `usage` block cut. Deliberate edits are
 * marked in the comment of the fixture (`Edited:`); every other field is as captured. The sub-agent transcript and
 * `meta.json` fixtures are `subagentTranscriptLines()` and `subagentMeta` below.
 */
export function liveHookInputs(cwd: string, transcript = `${cwd}/transcript.jsonl`) {
  const base = hookInputs(cwd, transcript)
  const common = { session_id: SESSION, transcript_path: transcript, cwd }
  const turn = { ...common, prompt_id: PROMPT_ID, permission_mode: 'default' }
  const tool = { ...turn, effort: { level: 'medium' } }
  const BG = 'a0b1c2d3e4f5a6b70'
  const NESTED = 'a1b2c3d4e5f6a7b80'
  const WF = 'a2c3d4e5f6a7b8c90'
  const inAgent = (id: string, type = 'general-purpose') => ({ ...tool, agent_id: id, agent_type: type })
  const usage = { input_tokens: 2, output_tokens: 9 }
  return {
    ...base,
    /** Agent call without `model`: the model key is absent from `tool_input`. */
    preToolUseAgentNoModel: {
      ...tool,
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_input: {
        description: 'Run echo sub1 check',
        prompt: 'run Bash: echo sub1 then reply ok',
        subagent_type: 'general-purpose',
        run_in_background: false,
      },
      tool_use_id: 'toolu_01AgentNoModel0000000000',
    },
    /** Agent call with an explicit model alias, as the parent sent it. */
    preToolUseAgentModel: {
      ...tool,
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_input: {
        description: 'Reply ok check',
        prompt: 'reply ok',
        model: 'sonnet',
        run_in_background: false,
      },
      tool_use_id: 'toolu_01AgentModel0000000000',
    },
    /** A finished foreground Agent call: `resolvedModel` is the full id the sub-agent ran on. */
    postToolUseAgent: {
      ...tool,
      hook_event_name: 'PostToolUse',
      tool_name: 'Agent',
      tool_input: {
        description: 'Reply ok check',
        prompt: 'reply ok',
        model: 'sonnet',
        run_in_background: false,
      },
      tool_response: {
        status: 'completed',
        prompt: 'reply ok',
        agentId: AGENT,
        agentType: 'general-purpose',
        content: [{ type: 'text', text: 'ok' }],
        resolvedModel: 'claude-sonnet-5-5',
        totalDurationMs: 1435,
        totalTokens: 22931,
        totalToolUseCount: 0,
        usage,
        canContinueAgent: true,
      },
      tool_use_id: 'toolu_01AgentModel0000000000',
      duration_ms: 1435,
    },
    /** A background Agent call: the PostToolUse returns at once with `isAsync` and `status: 'async_launched'`. */
    postToolUseAgentBackground: {
      ...tool,
      hook_event_name: 'PostToolUse',
      tool_name: 'Agent',
      tool_input: { description: 'Background task', prompt: 'run Bash: sleep 8', run_in_background: true },
      tool_response: {
        isAsync: true,
        status: 'async_launched',
        agentId: BG,
        description: 'Background task',
        resolvedModel: 'claude-haiku-5-5',
        prompt: 'run Bash: sleep 8',
        outputFile: `${cwd}/tasks/${BG}.output`,
        canReadOutputFile: true,
        canContinueAgent: true,
      },
      tool_use_id: 'toolu_01AgentBackground00000',
      duration_ms: 12,
    },
    subagentStartBackground: {
      ...common,
      prompt_id: PROMPT_ID,
      agent_id: BG,
      agent_type: 'general-purpose',
      hook_event_name: 'SubagentStart',
    },
    /** The Agent call a sub-agent makes: it carries the PARENT's agent id; the nested agent's own events carry its own. */
    preToolUseAgentNested: {
      ...inAgent(AGENT),
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_input: { description: 'Nested', prompt: 'reply nested', subagent_type: 'general-purpose' },
      tool_use_id: 'toolu_01AgentNested000000000',
    },
    subagentStartNested: {
      ...common,
      prompt_id: PROMPT_ID,
      agent_id: NESTED,
      agent_type: 'general-purpose',
      hook_event_name: 'SubagentStart',
    },
    /** A SubagentStop whose parent is a still running background task (listed in `background_tasks`). */
    subagentStopBackground: {
      ...inAgent(BG),
      hook_event_name: 'SubagentStop',
      stop_hook_active: false,
      agent_transcript_path: `${cwd}/subagents/agent-${BG}.jsonl`,
      last_assistant_message: 'ok',
      background_tasks: [
        {
          id: BG,
          type: 'subagent',
          status: 'running',
          description: 'Background task',
          agent_type: 'general-purpose',
        },
      ],
      session_crons: [],
    },
    /** MCP tool calls: `mcp__<server>__<tool>`, `mcp_server`, and a `tool_response` that is the content array itself. */
    preToolUseMcp: {
      ...tool,
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__cap__ping',
      tool_input: { word: 'hello' },
      tool_use_id: 'toolu_01Mcp0000000000000000',
      mcp_server: { name: 'cap', source: 'project' },
    },
    postToolUseMcp: {
      ...tool,
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__cap__ping',
      tool_input: { word: 'hello' },
      tool_response: [{ type: 'text', text: 'pong' }],
      tool_use_id: 'toolu_01Mcp0000000000000000',
      duration_ms: 5,
      mcp_server: { name: 'cap', source: 'project' },
    },
    /** Edited: shape of the captured Bash call inside a sub-agent; id, agent id and duration come from different runs. */
    postToolUseInSubagent: {
      ...inAgent(AGENT),
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'echo sub', description: 'Echo sub' },
      tool_response: {
        stdout: 'sub',
        stderr: '',
        interrupted: false,
        isImage: false,
        noOutputExpected: false,
      },
      tool_use_id: 'toolu_01InAgent00000000000000',
      duration_ms: 2105,
    },
    /**
     * Foreground Agent call that named no model: `tool_input` has no `model`, `resolvedModel` is the PARENT's model
     * (`claude-haiku-5-5`, run 1).
     */
    postToolUseAgentNoModel: {
      ...tool,
      hook_event_name: 'PostToolUse',
      tool_name: 'Agent',
      tool_input: {
        description: 'Run echo sub1 check',
        prompt: 'run Bash: echo sub1 then reply ok',
        subagent_type: 'general-purpose',
        run_in_background: false,
      },
      tool_response: {
        status: 'completed',
        prompt: 'run Bash: echo sub1 then reply ok',
        agentId: AGENT,
        agentType: 'general-purpose',
        toolsUsed: ['Bash'],
        content: [{ type: 'text', text: 'sub1\n\nOk' }],
        resolvedModel: 'claude-haiku-5-5',
        totalDurationMs: 5032,
        totalTokens: 26367,
        totalToolUseCount: 1,
        usage,
      },
      tool_use_id: 'toolu_01AgentNoModel0000000000',
      duration_ms: 5032,
    },
    /** Delivered as a UserPromptSubmit when a background agent finishes; a second Stop follows (run 2). */
    userPromptSubmitTaskNotification: {
      ...common,
      prompt_id: '00000000-0000-4000-8000-000000000002',
      permission_mode: 'default',
      hook_event_name: 'UserPromptSubmit',
      prompt: `<task-notification>\n<task-id>${BG}</task-id>\n<tool-use-id>toolu_01AgentBackground00000</tool-use-id>\n<output-file>${cwd}/tasks/${BG}.output</output-file>\n<status>completed</status>\n<summary>Agent "Background task" finished</summary>\n<note>A task-notification fires each time this agent stops with no live background children of its own. The user can send it another message and resume it, so the same task-id may notify more than once.</note>\n<result>ok</result>\n<usage><subagent_tokens>24903</subagent_tokens><tool_uses>1</tool_uses><duration_ms>12134</duration_ms></usage>\n</task-notification>`,
    },
    /** The Stop after the notification: nothing runs any more (`background_tasks` is empty). */
    stopAfterNotification: {
      ...tool,
      prompt_id: '00000000-0000-4000-8000-000000000002',
      hook_event_name: 'Stop',
      stop_hook_active: false,
      last_assistant_message: 'done',
      background_tasks: [],
      session_crons: [],
    },
    /** SubagentStop of a workflow agent: its transcript lives under `subagents/workflows/<runId>/` (run 4). */
    subagentStopWorkflow: {
      ...inAgent(WF, 'workflow-subagent'),
      hook_event_name: 'SubagentStop',
      stop_hook_active: false,
      agent_transcript_path: `${cwd}/subagents/workflows/wf_a0669be0-a65/agent-${WF}.jsonl`,
      last_assistant_message: 'ok',
      background_tasks: [
        {
          id: 'wieeulufb',
          type: 'workflow',
          status: 'running',
          description: 'One agent runs sleep 10 and echo wf via Bash, replies ok',
          name: 'sleep-echo-ok',
        },
      ],
      session_crons: [],
    },
    /** MCP call made INSIDE a sub-agent: the hook carries that agent's `agent_id` and `agent_type` (run 2). */
    preToolUseMcpInSubagent: {
      ...inAgent(AGENT),
      hook_event_name: 'PreToolUse',
      tool_name: 'mcp__cap__ping',
      tool_input: { word: 'hi' },
      tool_use_id: 'toolu_01McpInSubagent0000000',
      mcp_server: { name: 'cap', source: 'project' },
    },
    postToolUseMcpInSubagent: {
      ...inAgent(AGENT),
      hook_event_name: 'PostToolUse',
      tool_name: 'mcp__cap__ping',
      tool_input: { word: 'hi' },
      tool_response: [{ type: 'text', text: 'pong' }],
      tool_use_id: 'toolu_01McpInSubagent0000000',
      duration_ms: 2,
      mcp_server: { name: 'cap', source: 'project' },
    },
    /** A failed call: `error` and `is_interrupt` instead of `tool_response`, still with `duration_ms`. */
    postToolUseFailure: {
      ...tool,
      hook_event_name: 'PostToolUseFailure',
      tool_name: 'Bash',
      tool_input: { command: 'cat /nonexistent', description: 'Read a missing file' },
      tool_use_id: 'toolu_01Failure000000000000',
      error: 'Exit code 1\ncat: /nonexistent: No such file or directory',
      is_interrupt: false,
      duration_ms: 784,
    },
    /** A background Bash task: the PostToolUse returns at once with `backgroundTaskId`. */
    postToolUseBashBackground: {
      ...tool,
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'sleep 6; echo shell', description: 'Sleep', run_in_background: true },
      tool_response: {
        stdout: '',
        stderr: '',
        interrupted: false,
        isImage: false,
        noOutputExpected: false,
        backgroundTaskId: 'bey2kmy8w',
        backgroundOutputPath: `${cwd}/tasks/bey2kmy8w.output`,
      },
      tool_use_id: 'toolu_01BashBackground000000',
      duration_ms: 964,
    },
    /** A workflow launch: `async_launched`, no agent id; its agents report `agent_type: 'workflow-subagent'`. */
    postToolUseWorkflow: {
      ...tool,
      hook_event_name: 'PostToolUse',
      tool_name: 'Workflow',
      tool_input: {
        script:
          "export const meta = {\n  name: 'sleep-echo-ok',\n  description: 'One agent runs sleep 10 and echo wf via Bash, replies ok',\n  phases: [{ title: 'Run' }],\n}\nphase('Run')\nconst r = await agent(\"Use the Bash tool to run exactly: sleep 10; echo wf\\nThen reply with exactly: ok\", {label: 'sleep-echo', phase: 'Run'})\nreturn r\n",
      },
      tool_response: {
        status: 'async_launched',
        taskId: 'wieeulufb',
        taskType: 'local_workflow',
        workflowName: 'sleep-echo-ok',
        runId: 'wf_a0669be0-a65',
        summary: 'One agent runs sleep 10 and echo wf via Bash, replies ok',
        transcriptDir: `${cwd}/subagents/workflows/wf_a0669be0-a65`,
        scriptPath: `${cwd}/workflows/scripts/sleep-echo-ok-wf_a0669be0-a65.js`,
      },
      tool_use_id: 'toolu_01Workflow00000000000',
      duration_ms: 4,
    },
    subagentStartWorkflow: {
      ...common,
      prompt_id: PROMPT_ID,
      agent_id: WF,
      agent_type: 'workflow-subagent',
      hook_event_name: 'SubagentStart',
    },
    /**
     * Edited: COMBINES entries of three captured Stops (workflow from run 4, shell from run 3, subagent from run 2);
     * every captured Stop carried exactly one entry. The workflow entry has `name`, not `agent_type`; the shell
     * entry has `command`.
     */
    stopWithBackgroundTasks: {
      ...tool,
      hook_event_name: 'Stop',
      stop_hook_active: false,
      last_assistant_message: 'launched',
      background_tasks: [
        {
          id: 'wieeulufb',
          type: 'workflow',
          status: 'running',
          description: 'One agent runs sleep 10 and echo wf via Bash, replies ok',
          name: 'sleep-echo-ok',
        },
        {
          id: 'bey2kmy8w',
          type: 'shell',
          status: 'running',
          description: 'Sleep',
          command: 'sleep 6; echo shell',
        },
        {
          id: BG,
          type: 'subagent',
          status: 'running',
          description: 'Background task',
          agent_type: 'general-purpose',
        },
      ],
      session_crons: [],
    },
  }
}

/**
 * `agent-<id>.jsonl` of a sub-agent as 2.1.336 writes it (next to `<session>.jsonl`, under `<session>/subagents/`).
 * Every line carries `agentId`, `sessionId`, `isSidechain: true`; only ASSISTANT lines carry `message.model` and
 * `requestedModel`. Other line types (the first user line, attachments, `api-request*`, `data-flow-records`) have
 * neither. Captured from a run whose Agent call named `model: 'sonnet'`; heavy attachments are cut.
 */
export function subagentTranscriptLines(model: string, agentId = AGENT): string[] {
  const line = (o: Record<string, unknown>) =>
    JSON.stringify({ isSidechain: true, agentId, sessionId: SESSION, version: '2.1.336', ...o })
  return [
    line({
      parentUuid: null,
      promptId: PROMPT_ID,
      type: 'user',
      message: { role: 'user', content: 'reply ok' },
    }),
    line({
      type: 'attachment',
      attachment: { type: 'hook_success', hookEvent: 'SubagentStart', exitCode: 0 },
    }),
    line({ type: 'attachment', attachment: { type: 'model', identity: { modelId: model } } }),
    JSON.stringify({ type: 'data-flow-records', v: 1, sessionId: SESSION, agentId, records: [] }),
    JSON.stringify({
      type: 'api-request',
      sessionId: SESSION,
      agentId,
      querySource: 'agent:builtin:general-purpose',
      params: { model },
    }),
    line({
      message: {
        model,
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
      },
      requestId: 'req_1',
      requestedModel: model,
      attributionAgent: 'general-purpose',
      type: 'assistant',
      effort: 'medium',
    }),
    line({
      type: 'attachment',
      attachment: { type: 'hook_success', hookEvent: 'SubagentStop', exitCode: 0 },
    }),
  ]
}

/**
 * `agent-<id>.meta.json` samples. `model` is the alias the call named, or the parent's full id with
 * `modelNotNamed: true`; a nested agent has `parentAgentId` and `spawnDepth: 2`; `toolUseId` is the Agent call's
 * PreToolUse `tool_use_id`. A background agent has `requestShape: 'background'` (and `launchedWithDefaults`).
 */
export const subagentMeta = {
  named: {
    agentType: 'general-purpose',
    isBuiltIn: true,
    description: 'Reply ok check',
    toolUseId: 'toolu_01AgentModel0000000000',
    spawnDepth: 1,
    requestShape: 'foreground',
    requestNonInteractive: true,
    model: 'sonnet',
    pickedEffortModel: 'claude-haiku-5-5',
    finished: true,
  },
  notNamed: {
    agentType: 'general-purpose',
    isBuiltIn: true,
    description: 'Run echo sub1 check',
    toolUseId: 'toolu_01AgentNoModel0000000000',
    spawnDepth: 1,
    requestShape: 'foreground',
    requestNonInteractive: true,
    model: 'claude-haiku-5-5',
    modelNotNamed: true,
    pickedEffortModel: 'claude-haiku-5-5',
    finished: true,
  },
  nested: {
    agentType: 'general-purpose',
    isBuiltIn: true,
    description: 'Reply nested sub-agent',
    toolUseId: 'toolu_01AgentNested000000000',
    parentAgentId: AGENT,
    spawnDepth: 2,
    requestShape: 'foreground',
    requestNonInteractive: true,
    model: 'claude-haiku-5-5',
    modelNotNamed: true,
    pickedEffortModel: 'claude-haiku-5-5',
    finished: true,
  },
  background: {
    agentType: 'general-purpose',
    isBuiltIn: true,
    launchedWithDefaults: true,
    description: 'Background task',
    toolUseId: 'toolu_01AgentBackground00000',
    spawnDepth: 1,
    requestShape: 'background',
    requestNonInteractive: true,
    model: 'claude-haiku-5-5',
    modelNotNamed: true,
    pickedEffortModel: 'claude-haiku-5-5',
    finished: true,
  },
}

export const HOOK_AGENT_BACKGROUND = 'a0b1c2d3e4f5a6b70'
export const HOOK_AGENT_NESTED = 'a1b2c3d4e5f6a7b80'
