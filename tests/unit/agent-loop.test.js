/**
 * Integration tests for the Agent loop (src/agent/Agent.js).
 *
 * All LLM traffic is mocked: no network, no real ~/.openagent (vitest setup
 * isolates OPENAGENT_HOME). Covers:
 *   1. scripted tool call then final answer (non-streaming)
 *   2. max_iterations stop
 *   3. permission denial returns an error result to the model; loop continues
 *   4. streaming path (tool call then final answer) and non-streaming fallback
 *      when chatStream throws
 *   5. evaluateLoopGuards(): the shared guard sequence extracted from both loops
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Agent } from '../../src/agent/Agent.js';
import { ToolRegistry } from '../../src/tools/ToolRegistry.js';
import { PermissionEngine } from '../../src/permissions/PermissionEngine.js';

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Build a registry with one echo tool that records every call it receives. */
function makeEchoRegistry(executeImpl) {
  const calls = [];
  const registry = new ToolRegistry();
  registry.register({
    name: 'echo_tool',
    description: 'Echo the given text back. Test-only tool.',
    parameters: { type: 'object', properties: { text: { type: 'string' } } },
    execute: async (args) => {
      calls.push(args);
      if (executeImpl) return executeImpl(args);
      return { success: true, echoed: args?.text ?? null };
    },
  });
  return { registry, calls };
}

/** Build a registry with one write-class tool that must never execute in the denial test. */
function makeWriteRegistry() {
  const calls = [];
  const registry = new ToolRegistry();
  registry.register({
    name: 'write_thing',
    description: 'Write-class test tool.',
    permission: 'write',
    parameters: { type: 'object', properties: { path: { type: 'string' } } },
    execute: async (args) => {
      calls.push(args);
      return { success: true };
    },
  });
  return { registry, calls };
}

/** A non-streaming response with a single tool call. */
function toolCallResponse(name, args, id = 'call_1') {
  return {
    content: '',
    toolCalls: [{ id, name, arguments: args }],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    finishReason: 'tool_calls',
  };
}

/** A non-streaming final-answer response. */
function finalResponse(content) {
  return {
    content,
    toolCalls: [],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    finishReason: 'stop',
  };
}

const tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

// ─── 1. Scripted tool call then final answer ────────────────────────────────

describe('Agent.run() non-streaming loop', () => {
  it('executes a scripted tool call, feeds the result back, and returns the final answer', async () => {
    const { registry, calls } = makeEchoRegistry();
    const chatWithTools = vi.fn()
      .mockResolvedValueOnce(toolCallResponse('echo_tool', { text: 'hello' }))
      .mockResolvedValueOnce(finalResponse('The final answer is 42.'));

    const agent = new Agent({
      model: 'test/model',
      client: { chatWithTools, chatStream: vi.fn() },
      tools: registry,
      streaming: false,
      verbose: false,
    });

    const result = await agent.run('do the thing');

    expect(calls).toHaveLength(1);
    expect(calls[0].text).toBe('hello');
    expect(result.response).toBe('The final answer is 42.');
    expect(result.iterations).toBe(2);
    expect(result.stopReason).toBe('completed');
    expect(result.completed).toBe(true);
    expect(chatWithTools).toHaveBeenCalledTimes(2);

    // The second model call must include the tool result message for call_1.
    const secondCallMessages = chatWithTools.mock.calls[1][0];
    const toolMessage = secondCallMessages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_1');
    expect(toolMessage).toBeDefined();
    expect(toolMessage.content).toContain('"echoed":"hello"');
  });

  it('stops with max_iterations when the model keeps calling tools', async () => {
    const { registry, calls } = makeEchoRegistry();
    let n = 0;
    const chatWithTools = vi.fn().mockImplementation(async () =>
      toolCallResponse('echo_tool', { text: `round ${++n}` }, `call_${n}`)
    );

    const agent = new Agent({
      model: 'test/model',
      client: { chatWithTools, chatStream: vi.fn() },
      tools: registry,
      streaming: false,
      verbose: false,
      maxIterations: 2,
    });

    const result = await agent.run('loop forever');

    expect(result.stopReason).toBe('max_iterations');
    expect(result.completed).toBe(false);
    expect(result.iterations).toBe(2);
    expect(chatWithTools).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(2);
    expect(result.response).toContain('iteration limit (2)');
  });

  it('returns a permission-denial error result to the model and keeps the loop going', async () => {
    const { registry, calls } = makeWriteRegistry();
    // Read-only mode denies write-class tools without needing an approval handler.
    const engine = new PermissionEngine({
      workingDir: os.tmpdir(),
      mode: 'read-only',
      loadSettings: false,
    });
    registry.setPermissionEngine(engine);

    const chatWithTools = vi.fn()
      .mockResolvedValueOnce(toolCallResponse('write_thing', { path: 'note.txt' }))
      .mockResolvedValueOnce(finalResponse('The file was not written because permission was denied.'));

    const agent = new Agent({
      model: 'test/model',
      client: { chatWithTools, chatStream: vi.fn() },
      tools: registry,
      streaming: false,
      verbose: false,
    });

    const result = await agent.run('write the note');

    // The tool itself never ran.
    expect(calls).toHaveLength(0);
    expect(chatWithTools).toHaveBeenCalledTimes(2);
    expect(result.iterations).toBe(2);
    expect(result.stopReason).toBe('completed');
    expect(result.response).toBe('The file was not written because permission was denied.');

    // The model received the denial as a tool result, not as a thrown error.
    const secondCallMessages = chatWithTools.mock.calls[1][0];
    const toolMessage = secondCallMessages.find((m) => m.role === 'tool' && m.tool_call_id === 'call_1');
    expect(toolMessage).toBeDefined();
    expect(toolMessage.content).toContain('Permission denied');
    expect(toolMessage.content).toContain('PERMISSION_DENIED');
  });
});

// ─── 4. Streaming path ──────────────────────────────────────────────────────

describe('Agent.run() streaming path', () => {
  it('streams content + a tool call, executes the tool, then returns the streamed final answer', async () => {
    const { registry, calls } = makeEchoRegistry();
    const chatStream = vi.fn()
      .mockImplementationOnce(async function* () {
        yield { type: 'content', content: 'Checking the echo tool.' };
        yield {
          type: 'tool_calls',
          toolCalls: [{ id: 'call_1', name: 'echo_tool', arguments: { text: 'streamed' } }],
        };
        yield { type: 'done', usage: { total_tokens: 12 }, finishReason: 'tool_calls' };
      })
      .mockImplementationOnce(async function* () {
        yield { type: 'content', content: 'Streamed final answer: 42.' };
        yield { type: 'done', usage: { total_tokens: 8 }, finishReason: 'stop' };
      });

    const agent = new Agent({
      model: 'test/model',
      client: { chatWithTools: vi.fn(), chatStream },
      tools: registry,
      streaming: true,
      verbose: false,
    });

    const result = await agent.run('echo something');

    expect(calls).toHaveLength(1);
    expect(calls[0].text).toBe('streamed');
    expect(chatStream).toHaveBeenCalledTimes(2);
    expect(result.response).toBe('Streamed final answer: 42.');
    expect(result.iterations).toBe(2);
    expect(result.stopReason).toBe('completed');
    expect(result.completed).toBe(true);
  });

  it('falls back to non-streaming chatWithTools when chatStream throws synchronously', async () => {
    const { registry } = makeEchoRegistry();
    const chatStream = vi.fn().mockImplementation(() => {
      throw new Error('stream endpoint unavailable');
    });
    const chatWithTools = vi.fn().mockResolvedValueOnce(finalResponse('Fallback answer.'));

    const agent = new Agent({
      model: 'test/model',
      client: { chatWithTools, chatStream },
      tools: registry,
      streaming: true,
      verbose: false,
    });

    const result = await agent.run('answer without streaming');

    expect(chatStream).toHaveBeenCalledTimes(1);
    expect(chatWithTools).toHaveBeenCalledTimes(1);
    expect(result.response).toBe('Fallback answer.');
    expect(result.stopReason).toBe('completed');
    expect(result.completed).toBe(true);
    expect(result.iterations).toBe(1);
  });

  it('falls back to non-streaming chatWithTools when the stream errors mid-iteration', async () => {
    const { registry } = makeEchoRegistry();
    const chatStream = vi.fn().mockImplementation(async function* () {
      yield { type: 'content', content: 'partial ' };
      throw new Error('stream broke mid-response');
    });
    const chatWithTools = vi.fn().mockResolvedValueOnce(finalResponse('Per-iteration fallback answer.'));

    const agent = new Agent({
      model: 'test/model',
      client: { chatWithTools, chatStream },
      tools: registry,
      streaming: true,
      verbose: false,
    });

    const result = await agent.run('answer without streaming');

    expect(chatStream).toHaveBeenCalledTimes(1);
    expect(chatWithTools).toHaveBeenCalledTimes(1);
    expect(result.response).toBe('Per-iteration fallback answer.');
    expect(result.stopReason).toBe('completed');
    expect(result.iterations).toBe(1);
  });
});

// ─── 5. evaluateLoopGuards(): shared guard sequence ─────────────────────────

describe('Agent.evaluateLoopGuards()', () => {
  function makeGuardAgent(overrides = {}) {
    return new Agent({
      model: 'test/model',
      client: { chatWithTools: vi.fn(), chatStream: vi.fn() },
      tools: new ToolRegistry(),
      streaming: false,
      verbose: false,
      ...overrides,
    });
  }

  it('returns { stop: false, nudges: [] } in a healthy loop', async () => {
    const agent = makeGuardAgent();
    const guard = await agent.evaluateLoopGuards(Date.now());
    expect(guard).toEqual({ stop: false, nudges: [] });
    expect(agent.stopReason).toBeNull();
  });

  it('stops on max_iterations and sets stopReason', async () => {
    const agent = makeGuardAgent({ maxIterations: 3 });
    agent.iterationCount = 3;
    const guard = await agent.evaluateLoopGuards(Date.now());
    expect(guard).toEqual({ stop: true, reason: 'max_iterations' });
    expect(agent.stopReason).toBe('max_iterations');
  });

  it('stops on max_runtime', async () => {
    const agent = makeGuardAgent({ maxRuntimeMs: 1000 });
    const guard = await agent.evaluateLoopGuards(Date.now() - 5000);
    expect(guard).toEqual({ stop: true, reason: 'max_runtime' });
    expect(agent.stopReason).toBe('max_runtime');
  });

  it('stops on max_tool_calls', async () => {
    const agent = makeGuardAgent({ maxToolCalls: 4 });
    agent.performanceMetrics.totalToolCalls = 4;
    const guard = await agent.evaluateLoopGuards(Date.now());
    expect(guard).toEqual({ stop: true, reason: 'max_tool_calls' });
    expect(agent.stopReason).toBe('max_tool_calls');
  });

  it('stops on stalled (repeated tool round)', async () => {
    const agent = makeGuardAgent({ maxStallIterations: 6 });
    agent.repeatedToolRoundCount = 6;
    const guard = await agent.evaluateLoopGuards(Date.now());
    expect(guard).toEqual({ stop: true, reason: 'stalled' });
    expect(agent.stopReason).toBe('stalled');
  });

  it('pushes the canonical file-stall nudge and keeps going', async () => {
    const agent = makeGuardAgent();
    agent.fileOperationHistory = [
      { toolName: 'read_file', filePath: 'a.js', iteration: 1 },
      { toolName: 'edit_file', filePath: 'a.js', iteration: 1 },
      { toolName: 'read_file', filePath: 'a.js', iteration: 2 },
      { toolName: 'edit_file', filePath: 'a.js', iteration: 2 },
    ];
    const before = agent.messages.length;
    const guard = await agent.evaluateLoopGuards(Date.now());
    expect(guard.stop).toBe(false);
    expect(guard.nudges).toHaveLength(1);
    expect(guard.nudges[0]).toBe(
      '[System] You are reading and editing "a.js" in a cycle without making meaningful progress. ' +
      "Stop re-reading files you've already edited. Either: (1) move on to the next file or task, " +
      "or (2) provide your final answer with the changes you've already made."
    );
    expect(agent.messages.length).toBe(before + 1);
    expect(agent.messages[agent.messages.length - 1]).toMatchObject({ role: 'user', content: guard.nudges[0] });
  });

  it('stops on no_progress', async () => {
    const agent = makeGuardAgent({ maxNoProgressIterations: 4 });
    agent.iterationsWithoutProgress = 4;
    const guard = await agent.evaluateLoopGuards(Date.now());
    expect(guard).toEqual({ stop: true, reason: 'no_progress' });
    expect(agent.stopReason).toBe('no_progress');
  });

  it('stops on dead_end and records the dominant error category', async () => {
    const agent = makeGuardAgent();
    agent.recentErrorCategories = ['UNKNOWN', 'UNKNOWN', 'UNKNOWN', 'UNKNOWN', 'UNKNOWN'];
    const guard = await agent.evaluateLoopGuards(Date.now());
    expect(guard).toEqual({ stop: true, reason: 'dead_end' });
    expect(agent.stopReason).toBe('dead_end');
    expect(agent._deadEndCategory).toBe('UNKNOWN');
  });

  it('pushes the canonical tool-type monotony nudge and keeps going', async () => {
    const agent = makeGuardAgent();
    for (let i = 1; i <= 4; i++) {
      agent.toolTypeHistory.push({ iteration: i, readCount: 1, writeCount: 0, execCount: 0, otherCount: 0 });
    }
    const guard = await agent.evaluateLoopGuards(Date.now());
    expect(guard.stop).toBe(false);
    expect(guard.nudges).toHaveLength(1);
    expect(guard.nudges[0]).toBe(
      '[System] read-only loop — agent is only reading files without making changes. ' +
      "Consider mixing your approach: if you've been reading files, try editing one. " +
      "If you've been editing, re-read the file to verify your changes. " +
      "If you've been running commands, try examining the output and making file changes."
    );
    expect(agent.messages[agent.messages.length - 1]).toMatchObject({ role: 'user', content: guard.nudges[0] });
  });
});
