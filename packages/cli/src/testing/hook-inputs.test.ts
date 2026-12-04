/** The captured hook inputs keep the shape the live timeline relies on (docs/research/claude-code-harness.md). */
import { describe, expect, it } from 'vitest'
import {
  HOOK_AGENT,
  HOOK_AGENT_NESTED,
  liveHookInputs,
  subagentMeta,
  subagentTranscriptLines,
} from './hook-inputs.js'

const inputs = liveHookInputs('/work/repo')

describe('liveHookInputs', () => {
  it('carries no personal detail', () => {
    const text = JSON.stringify(inputs)
    expect(text).not.toMatch(/\/Users\/|ladasoukup|spectado|spoor-memory/i)
  })

  it('has the Agent model only as an alias in the input and a full id in the response', () => {
    expect(inputs.preToolUseAgentNoModel.tool_input).not.toHaveProperty('model')
    // the Pre and the Post of one call carry the same input and id
    expect(inputs.preToolUseAgentNoModel.tool_input).toEqual(inputs.postToolUseAgentNoModel.tool_input)
    expect(inputs.preToolUseAgentNoModel.tool_use_id).toBe(inputs.postToolUseAgentNoModel.tool_use_id)
    expect(inputs.preToolUseAgentModel.tool_input.model).toBe('sonnet')
    expect(inputs.postToolUseAgent.tool_response.resolvedModel).toBe('claude-sonnet-5-5')
    expect(inputs.subagentStart).not.toHaveProperty('model')
  })

  it('marks background launches and keeps ids that pair the Pre and Post events', () => {
    expect(inputs.postToolUseAgentBackground.tool_response.isAsync).toBe(true)
    expect(inputs.postToolUseAgent.tool_use_id).toBe(inputs.preToolUseAgentModel.tool_use_id)
    expect(inputs.postToolUseMcp.tool_use_id).toBe(inputs.preToolUseMcp.tool_use_id)
    expect(inputs.postToolUseMcp.tool_name).toBe('mcp__cap__ping')
    expect(inputs.postToolUseFailure).toHaveProperty('error')
    expect(inputs.postToolUseFailure).not.toHaveProperty('tool_response')
  })

  it('attributes inner calls to the agent and lists background tasks by type', () => {
    expect(inputs.postToolUseInSubagent.agent_id).toBe(HOOK_AGENT)
    expect(inputs.preToolUseAgentNested.agent_id).toBe(HOOK_AGENT)
    expect(inputs.subagentStartNested.agent_id).toBe(HOOK_AGENT_NESTED)
    expect(inputs.stopWithBackgroundTasks.background_tasks.map((t) => t.type)).toEqual([
      'workflow',
      'shell',
      'subagent',
    ])
  })

  it('has the no-model Agent call resolve to the parent model, and the task notification followed by a second Stop', () => {
    expect(inputs.postToolUseAgentNoModel.tool_input).not.toHaveProperty('model')
    expect(inputs.postToolUseAgentNoModel.tool_response.resolvedModel).toBe('claude-haiku-5-5')
    expect(inputs.postToolUseAgentNoModel.duration_ms).toBeGreaterThan(0)
    expect(inputs.userPromptSubmitTaskNotification.prompt).toMatch(/^<task-notification>/)
    expect(inputs.stopAfterNotification.background_tasks).toEqual([])
  })

  it('keeps workflow agents and MCP calls inside sub-agents attributable', () => {
    expect(inputs.subagentStopWorkflow.agent_type).toBe('workflow-subagent')
    expect(inputs.subagentStopWorkflow.agent_transcript_path).toContain('/subagents/workflows/wf_')
    expect(inputs.preToolUseMcpInSubagent.agent_id).toBe(HOOK_AGENT)
    expect(inputs.postToolUseMcpInSubagent.agent_id).toBe(HOOK_AGENT)
    expect(inputs.postToolUseMcpInSubagent.tool_use_id).toBe(inputs.preToolUseMcpInSubagent.tool_use_id)
    expect(inputs.postToolUseMcpInSubagent.mcp_server).toEqual({ name: 'cap', source: 'project' })
  })

  it('has sub-agent transcript lines where only assistant lines carry the model', () => {
    const lines = subagentTranscriptLines('claude-sonnet-5-5').map((l) => JSON.parse(l))
    expect(lines.every((l) => l.agentId === HOOK_AGENT && typeof l.sessionId === 'string')).toBe(true)
    const withModel = lines.filter((l) => l.message?.model)
    expect(withModel.length).toBeGreaterThan(0)
    expect(withModel.every((l) => l.type === 'assistant' && l.requestedModel === 'claude-sonnet-5-5')).toBe(
      true,
    )
    expect(lines.filter((l) => l.type !== 'assistant').every((l) => !l.message?.model)).toBe(true)
  })

  it('links a nested agent to its parent in meta.json', () => {
    expect(subagentMeta.nested.parentAgentId).toBe(HOOK_AGENT)
    expect(subagentMeta.nested.spawnDepth).toBe(2)
    expect(subagentMeta.named.model).toBe('sonnet')
    expect(subagentMeta.notNamed.modelNotNamed).toBe(true)
    expect(subagentMeta.named.toolUseId).toBe(inputs.preToolUseAgentModel.tool_use_id)
    expect(subagentMeta.background.requestShape).toBe('background')
  })
})
