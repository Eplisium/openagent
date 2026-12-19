/**
 * Unit tests for GroupChat terminal-message detection.
 */

import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GroupChat } from '../../src/autogen/GroupChat.js';

/** Stub agent that replies with the next scripted message on each turn. */
function scriptedAgent(name, replies) {
  let i = 0;
  return {
    name,
    calls: 0,
    async run() {
      this.calls++;
      return { response: replies[Math.min(i++, replies.length - 1)] };
    },
  };
}

const stubClient = { chat: async () => ({ content: '' }) };

describe('GroupChat.isTerminalMessage', () => {
  const chat = new GroupChat({ client: stubClient });

  it('detects TERMINATE as a standalone word', () => {
    expect(chat.isTerminalMessage('All checks pass. TERMINATE')).toBe(true);
    expect(chat.isTerminalMessage('TERMINATE')).toBe(true);
    expect(chat.isTerminalMessage('Done.\n\n**TERMINATE**')).toBe(true);
  });

  it('still detects the bracketed phrases case-insensitively', () => {
    expect(chat.isTerminalMessage('Summary of the work. [TASK COMPLETE]')).toBe(true);
    expect(chat.isTerminalMessage('[Final Answer] 42')).toBe(true);
  });

  it('ignores casual uses of terminate, done and complete', () => {
    expect(chat.isTerminalMessage('We should terminate the worker process first.')).toBe(false);
    expect(chat.isTerminalMessage('The result is INDETERMINATE for now.')).toBe(false);
    expect(chat.isTerminalMessage('The job was TERMINATED by the OOM killer.')).toBe(false);
    expect(chat.isTerminalMessage('Step one is done and the draft is complete.')).toBe(false);
    expect(chat.isTerminalMessage('')).toBe(false);
    expect(chat.isTerminalMessage(undefined)).toBe(false);
  });
});

describe('GroupChat.run', () => {
  let dir = null;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
  });

  it('ends the discussion early when an agent says TERMINATE', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oa-groupchat-'));
    const planner = scriptedAgent('planner', ['Here is the plan.', 'The plan is final. TERMINATE']);
    const coder = scriptedAgent('coder', ['Implemented step 1.']);
    const chat = new GroupChat({ client: stubClient, agents: [planner, coder], maxTurns: 8 });

    const result = await chat.run('Build the thing', { workingDir: dir });

    expect(result.speakerHistory).toEqual(['planner', 'coder', 'planner']);
    expect(planner.calls).toBe(2);
    expect(coder.calls).toBe(1);
  });
});
