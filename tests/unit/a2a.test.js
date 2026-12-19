/**
 * Unit tests for A2A server task handling: without a configured task handler,
 * tasks are reported as failed instead of "processed successfully".
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { A2AAgent, A2AClient, TaskState } from '../../src/protocols/a2a.js';

let agent;
let baseUrl;

async function startAgent(options) {
  agent = new A2AAgent(options);
  await agent.start(0);
  baseUrl = `http://127.0.0.1:${agent.server.address().port}`;
}

async function sendTask(id, text) {
  const response = await fetch(`${baseUrl}/tasks/send`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0',
      method: 'tasks/send',
      params: { id, params: { message: { role: 'user', parts: [{ type: 'text', text }] } } },
      id: 1,
    }),
  });
  return response.json();
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(async () => {
  await agent?.stop();
  agent = null;
  vi.restoreAllMocks();
});

describe('A2AAgent task handling', () => {
  it('fails tasks when no task handler is configured', async () => {
    await startAgent();
    const body = await sendTask('task-1', 'summarize the repo');

    expect(body.result.status.state).toBe(TaskState.FAILED);
    expect(body.result.status.message.parts[0].text).toBe(
      'No task handler is configured on this A2A agent, so task task-1 was not processed.'
    );
    expect(JSON.stringify(body)).not.toContain('processed successfully');
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('No task handler configured'));

    const status = await new A2AClient(baseUrl).getTaskStatus('task-1');
    expect(status).toMatchObject({ success: true, state: TaskState.FAILED });
  });

  it('still uses a provided task handler', async () => {
    const taskHandler = vi.fn(async task => ({
      state: TaskState.COMPLETED,
      message: { role: 'agent', parts: [{ type: 'text', text: `echo: ${task.params.message.parts[0].text}` }] },
      artifacts: [{ name: 'result', parts: [{ type: 'text', text: 'done' }] }],
    }));
    await startAgent({ taskHandler });
    const body = await sendTask('task-2', 'hello');

    expect(taskHandler).toHaveBeenCalledTimes(1);
    expect(taskHandler.mock.calls[0][0]).toMatchObject({ id: 'task-2', params: { message: { role: 'user' } } });
    expect(body.result.status.state).toBe(TaskState.COMPLETED);
    expect(body.result.status.message.parts[0].text).toBe('echo: hello');
    expect(body.result.status.artifacts).toEqual([{ name: 'result', parts: [{ type: 'text', text: 'done' }] }]);
    expect(console.warn).not.toHaveBeenCalled();
  });
});
