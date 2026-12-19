/**
 * Unit tests for WorkflowGraph loop validation, the runtime cycle limit, and the
 * graph_run / graph_resume / graph_abort tools around interrupt points.
 */

import { describe, it, expect } from 'vitest';
import { GraphState } from '../../src/graph/GraphState.js';
import { WorkflowGraph } from '../../src/graph/WorkflowGraph.js';
import { END } from '../../src/graph/constants.js';
import { GraphCycleError } from '../../src/graph/errors.js';
import { createGraphTools } from '../../src/tools/graphTools.js';

const counterSchema = () => GraphState.define({
  count: { default: 0 },
  log: { default: () => [], reducer: (current, update) => [...current, ...update] },
});

/** agent <-> tools loop that leaves through a conditional edge once count reaches `limit`. */
function reactLoop(limit) {
  return new WorkflowGraph(counterSchema())
    .addNode('agent', (state) => ({ count: state.count + 1, log: ['agent'] }))
    .addNode('tools', () => ({ log: ['tools'] }))
    .setEntryPoint('agent')
    .addConditionalEdge('agent', (state) => (state.count >= limit ? 'done' : 'continue'), { continue: 'tools', done: END })
    .addEdge('tools', 'agent');
}

describe('WorkflowGraph loops', () => {
  it('compiles a loop that can exit through a conditional edge and runs it to END', async () => {
    const result = await reactLoop(3).compile().invoke({});
    expect(result.count).toBe(3);
    expect(result.log).toEqual(['agent', 'tools', 'agent', 'tools', 'agent']);
  });

  it('allows a conditional self-loop with an exit', async () => {
    const compiled = new WorkflowGraph(counterSchema())
      .addNode('retry', (state) => ({ count: state.count + 1 }))
      .setEntryPoint('retry')
      .addConditionalEdge('retry', (state) => (state.count < 4 ? 'again' : 'stop'), { again: 'retry', stop: END })
      .compile();
    expect((await compiled.invoke({})).count).toBe(4);
  });

  it('rejects an unconditional cycle that can never exit', () => {
    const graph = new WorkflowGraph(counterSchema())
      .addNode('a', () => ({}))
      .addNode('b', () => ({}))
      .setEntryPoint('a')
      .addEdge('a', 'b')
      .addEdge('b', 'a');
    expect(() => graph.compile()).toThrow(/Cycle detected with no exit: a → b → a/);
  });

  it('rejects a loop whose conditional routes all stay inside the loop', () => {
    const graph = new WorkflowGraph(counterSchema())
      .addNode('a', () => ({}))
      .addNode('b', () => ({}))
      .setEntryPoint('a')
      .addConditionalEdge('a', () => 'left', { left: 'b', right: 'b' })
      .addEdge('b', 'a');
    expect(() => graph.compile()).toThrow(/no exit/);
  });

  it('stops a loop that never takes its exit with GraphCycleError at maxCycles', async () => {
    const compiled = reactLoop(Infinity).compile({ maxCycles: 7 });
    const error = await compiled.invoke({}).catch(err => err);
    expect(error).toBeInstanceOf(GraphCycleError);
    expect(error.message).toMatch(/maximum cycle count of 7/);
  });
});

describe('graph tools with interrupts', () => {
  /** Registry-mode engine (the shape AgentSession exposes) with one interruptible workflow. */
  function approvalSession(interruptNodes) {
    const graph = new WorkflowGraph(GraphState.define({
      approved: { default: false },
      deployed: { default: false },
    }))
      .addNode('plan', () => ({}))
      .addNode('deploy', (state) => ({ deployed: state.approved === true }))
      .setEntryPoint('plan')
      .addEdge('plan', 'deploy')
      .addEdge('deploy', END)
      .interruptBefore(interruptNodes);
    const compiled = graph.compile();
    const session = {
      workflowRegistry: new Map([['release', { graph, compiled, registered: new Date().toISOString() }]]),
      activeGraphs: new Map(),
    };
    const tools = Object.fromEntries(createGraphTools(session).map(tool => [tool.name, tool]));
    return { session, compiled, tools };
  }

  it('graph_run reports the pause and graph_resume finishes the run', async () => {
    const { session, tools } = approvalSession(['deploy']);

    const paused = await tools.graph_run.execute({ input: {}, threadId: 't-1' });
    expect(paused).toMatchObject({ success: true, paused: true, graphName: 'release', threadId: 't-1', node: 'deploy' });
    expect(session.activeGraphs.has('t-1')).toBe(true);

    const done = await tools.graph_resume.execute({ threadId: 't-1', humanInput: { approved: true } });
    expect(done.success).toBe(true);
    expect(done.paused).toBeUndefined();
    expect(done.stateSummary).toMatchObject({ approved: true, deployed: true });
    expect(done.executionLog.map(entry => entry.node)).toEqual(['plan', 'deploy']);
    expect(session.activeGraphs.has('t-1')).toBe(false);
  });

  it('graph_abort ends a paused run without an unhandled rejection', async () => {
    const { session, compiled, tools } = approvalSession(['plan']);
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      // The pause before the entry node fires synchronously inside invoke()
      const paused = await tools.graph_run.execute({ input: {}, threadId: 't-2' });
      expect(paused).toMatchObject({ success: true, paused: true, node: 'plan' });

      const aborted = await tools.graph_abort.execute({ threadId: 't-2', reason: 'not today' });
      expect(aborted).toMatchObject({ success: true, aborted: true });
      await new Promise((resolve) => { setTimeout(resolve, 20); });

      expect(compiled.interruptManager.isPaused('t-2')).toBe(false);
      expect(session.activeGraphs.has('t-2')).toBe(false);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('graph_resume still resumes a paused run it did not start', async () => {
    const { compiled, tools } = approvalSession(['deploy']);
    const run = compiled.invoke({}, { threadId: 't-3' });
    await new Promise((resolve) => { setTimeout(resolve, 0); });
    expect(compiled.interruptManager.isPaused('t-3')).toBe(true);

    const result = await tools.graph_resume.execute({ threadId: 't-3', humanInput: { approved: true } });
    expect(result).toMatchObject({ success: true, resumed: true });
    expect((await run).deployed).toBe(true);
  });
});
