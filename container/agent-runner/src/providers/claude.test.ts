import { test, it, expect, describe } from 'bun:test';
import {
  createCompactionTracker,
  createSubagentReportTracker,
  createToolExecutionTracker,
  extractToolResultText,
  translateSdkMessage,
  translateStream,
} from './claude.js';
import type { ProviderEvent } from './types.js';
import { extractDataNumbers } from '../verification/numbers.js';
import { gateOutboundText } from '../verification/poll-gate.js';

test('extractToolResultText reads a string content block', () => {
  expect(extractToolResultText('TRC20 fee: 0.80 USDT')).toBe('TRC20 fee: 0.80 USDT');
});

test('extractToolResultText joins array text blocks', () => {
  const content = [
    { type: 'text', text: 'fee 0.80' },
    { type: 'text', text: ' net 0.1%' },
  ];
  expect(extractToolResultText(content)).toBe('fee 0.80 net 0.1%');
});

test('extractToolResultText returns empty for unknown shapes', () => {
  expect(extractToolResultText(undefined)).toBe('');
  expect(extractToolResultText(42 as unknown)).toBe('');
});

/**
 * The usage-limit notice arrives as an ORDINARY `assistant` message — same
 * shape the model's own replies use, text that reads like the agent wrote it.
 * The only thing separating "the agent said this" from "the harness said this"
 * is the `error` field beside the content (SDKAssistantMessage.error, sdk.d.ts).
 *
 * Never assert on the text: the wording is the SDK's to change, and matching it
 * is how this bug becomes unfixable. `error` is the contract.
 */
describe('translateSdkMessage — harness errors vs agent text', () => {
  /** Verbatim from logs/containers.log, jarvis rate-limited on a cron task. */
  const LIMIT_TEXT = "You've hit your limit · resets 9:50pm (Asia/Makassar)";

  function assistantMsg(content: unknown[], error?: string): unknown {
    const msg: Record<string, unknown> = {
      type: 'assistant',
      message: { content },
      parent_tool_use_id: null,
      uuid: 'u1',
      session_id: 's1',
    };
    if (error) msg.error = error;
    return msg;
  }

  it('routes a rate-limited assistant message to harness_error, not assistant_text', () => {
    const events = translateSdkMessage(assistantMsg([{ type: 'text', text: LIMIT_TEXT }], 'rate_limit'));

    expect(events).toEqual([{ type: 'harness_error', code: 'rate_limit', text: LIMIT_TEXT }]);
    // The load-bearing half: if this text escapes as assistant_text it gets
    // scratchpadded as the agent's own unwrapped output and dropped.
    expect(events.some((e) => e.type === 'assistant_text')).toBe(false);
  });

  it('carries every SDK error code through, not just rate_limit', () => {
    for (const code of ['authentication_failed', 'billing_error', 'invalid_request', 'max_output_tokens']) {
      const events = translateSdkMessage(assistantMsg([{ type: 'text', text: 'nope' }], code));
      expect(events).toEqual([{ type: 'harness_error', code, text: 'nope' }]);
    }
  });

  it('concatenates multi-part harness text so the reset time survives', () => {
    const events = translateSdkMessage(
      assistantMsg(
        [
          { type: 'text', text: "You've hit your limit" },
          { type: 'text', text: ' · resets 9:50pm' },
        ],
        'rate_limit',
      ),
    );
    expect(events).toEqual([
      { type: 'harness_error', code: 'rate_limit', text: "You've hit your limit · resets 9:50pm" },
    ]);
  });

  it('still emits harness_error when the errored message carries no text', () => {
    // Defensive: the event drives nudge suppression, so it must fire even
    // with nothing to say. poll-loop supplies fallback wording from `code`.
    expect(translateSdkMessage(assistantMsg([], 'server_error'))).toEqual([
      { type: 'harness_error', code: 'server_error', text: '' },
    ]);
  });

  it('does not emit tool_use_start from an errored message', () => {
    // An orphan tool_use_start (no pairing tool_use_end can arrive — the turn
    // failed) suppresses the poll-loop's idle watchdog.
    const events = translateSdkMessage(assistantMsg([{ type: 'tool_use', id: 'tu_1' }], 'rate_limit'));
    expect(events.some((e) => e.type === 'tool_use_start')).toBe(false);
  });

  it('REGRESSION: an assistant message with no error still yields assistant_text', () => {
    expect(translateSdkMessage(assistantMsg([{ type: 'text', text: 'Готово, отчёт собран.' }]))).toEqual([
      { type: 'assistant_text', text: 'Готово, отчёт собран.' },
    ]);
  });

  it('REGRESSION: an unerrored message still yields text + tool_use in order', () => {
    const events = translateSdkMessage(
      assistantMsg([
        { type: 'text', text: 'Проверяю…' },
        { type: 'tool_use', id: 'tu_1' },
      ]),
    );
    expect(events).toEqual([
      { type: 'assistant_text', text: 'Проверяю…' },
      { type: 'tool_use_start', id: 'tu_1' },
    ]);
  });

  it('REGRESSION: still maps the non-assistant messages the poll-loop relies on', () => {
    expect(translateSdkMessage({ type: 'system', subtype: 'init', session_id: 'sess-1' })).toEqual([
      { type: 'init', continuation: 'sess-1' },
    ]);
    expect(translateSdkMessage({ type: 'result', result: 'done' })).toEqual([{ type: 'result', text: 'done' }]);
    expect(translateSdkMessage({ type: 'system', subtype: 'rate_limit_event' })).toEqual([
      { type: 'error', message: 'Rate limit', retryable: false, classification: 'quota' },
    ]);
  });
});

/**
 * A subagent's messages arrive in the parent's stream, told apart only by
 * `parent_tool_use_id`. Shapes below are as the CLI sends them.
 */
describe('translateSdkMessage — subagent messages', () => {
  const PARENT = 'toolu_agent';
  const sub = (type: 'assistant' | 'user', content: unknown[], extra: object = {}): unknown => ({
    type,
    message: { content },
    parent_tool_use_id: PARENT,
    session_id: 's1',
    ...extra,
  });

  it('a <message> block written by a subagent gives no event', () => {
    const text = '<message to="owner">not from the agent</message>';
    expect(translateSdkMessage(sub('assistant', [{ type: 'text', text }]))).toEqual([]);
  });

  it('its tool calls are still tracked, without the text beside them', () => {
    const events = translateSdkMessage(
      sub('assistant', [
        { type: 'text', text: '<message to="owner">hi</message>' },
        { type: 'tool_use', id: 'inner', name: 'Bash', input: {} },
      ]),
    );
    expect(events).toEqual([{ type: 'tool_use_start', id: 'inner' }]);
  });

  it('its tool result closes the call but carries no output: the parent has not seen it', () => {
    const events = translateSdkMessage(
      sub('user', [{ type: 'tool_result', tool_use_id: 'inner', content: 'raw 142.37' }]),
    );
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'tool_use_end', id: 'inner' });
    expect((events[0] as { output?: string }).output).toBeUndefined();
  });

  it('a harness error inside a subagent is no notice to the chat', () => {
    const events = translateSdkMessage(sub('assistant', [{ type: 'text', text: 'limit' }], { error: 'rate_limit' }));
    expect(events).toEqual([]);
  });

  it('no result, init or status event comes out of a message that belongs to a subagent', () => {
    for (const m of [
      { type: 'result', subtype: 'success', result: '<message to="owner">x</message>' },
      { type: 'system', subtype: 'init', session_id: 'other-session' },
      { type: 'system', subtype: 'compact_boundary' },
    ]) {
      expect(translateSdkMessage({ ...m, parent_tool_use_id: PARENT })).toEqual([]);
    }
  });

  it("the parent's own Agent result keeps its output — that is the report it received", () => {
    const events = translateSdkMessage({
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: PARENT, content: [{ type: 'text', text: 'depth 77.5' }] }] },
      parent_tool_use_id: null,
    });
    expect(events).toEqual([{ type: 'tool_use_end', id: PARENT, output: 'depth 77.5' }]);
  });
});

/**
 * A background subagent's Agent call returns "launched" at once; the report
 * reaches the parent later, in a notification the stream shows only as
 * `task_notification`.
 */
describe('subagent report tracker', () => {
  const text = (t: string, parent: string | null = 'agent-1'): unknown => ({
    type: 'assistant',
    message: { content: [{ type: 'text', text: t }] },
    parent_tool_use_id: parent,
  });
  const toolUse = (parent = 'agent-1'): unknown => ({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'inner', name: 'Bash', input: {} }] },
    parent_tool_use_id: parent,
  });
  const done = (id: string, summary = 'Agent "look" completed'): unknown => ({
    type: 'system',
    subtype: 'task_notification',
    tool_use_id: id,
    status: 'completed',
    summary,
  });

  it('hands over what the subagent wrote after its last tool call', () => {
    const r = createSubagentReportTracker();
    expect(r.onMessage(text('looking at 12.5'))).toEqual([]);
    expect(r.onMessage(toolUse())).toEqual([]);
    expect(r.onMessage(text('depth 77.5'))).toEqual([]);
    expect(r.onMessage(text('tempo 2.4'))).toEqual([]);
    expect(r.onMessage(done('agent-1'))).toEqual([
      { type: 'tool_use_end', id: 'agent-1', output: 'depth 77.5\ntempo 2.4' },
    ]);
  });

  it('keeps parallel subagents apart', () => {
    const r = createSubagentReportTracker();
    r.onMessage(text('one 11.5', 'agent-1'));
    r.onMessage(text('two 22.5', 'agent-2'));
    expect(r.onMessage(done('agent-2'))).toEqual([{ type: 'tool_use_end', id: 'agent-2', output: 'two 22.5' }]);
    expect(r.onMessage(done('agent-1'))).toEqual([{ type: 'tool_use_end', id: 'agent-1', output: 'one 11.5' }]);
  });

  it('gives nothing for a call no subagent text was streamed for: the summary may be the parent\'s own words', () => {
    const r = createSubagentReportTracker();
    expect(r.onMessage(done('toolu_bash', 'Check that depth is 142.37'))).toEqual([]);
    r.onMessage(text('depth 77.5', 'agent-1'));
    expect(r.onMessage(done('toolu_bash', 'Check that depth is 142.37'))).toEqual([]);
  });

  it("ignores the agent's own text and notifications without a call", () => {
    const r = createSubagentReportTracker();
    expect(r.onMessage(text('mine 33.5', null))).toEqual([]);
    expect(r.onMessage({ type: 'system', subtype: 'task_notification', summary: 'x' })).toEqual([]);
  });

  it('the gate accepts a number from the report and refuses one only the subagent has read', async () => {
    const events = await collect([
      toolUse(),
      {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'inner', content: 'raw 142.37' }] },
        parent_tool_use_id: 'agent-1',
      },
      text('depth 77.5'),
      done('agent-1'),
    ]);
    const seen = events.map((e) => (e.type === 'tool_use_end' ? (e.output ?? '') : '')).join('\n');
    const grounding = extractDataNumbers(seen);
    expect(gateOutboundText('<message to="owner">глубина 77.5</message>', grounding).grounded).toBe(true);
    expect(gateOutboundText('<message to="owner">глубина 142.37</message>', grounding).ungrounded).toEqual(['142.37']);
  });
});

/** Every event `translateStream` gives for these SDK messages. */
async function collect(messages: unknown[]): Promise<ProviderEvent[]> {
  async function* sdk() {
    yield* messages;
  }
  const events: ProviderEvent[] = [];
  const trackers = { tools: createToolExecutionTracker(), compaction: createCompactionTracker(), isAborted: () => false };
  for await (const e of translateStream(sdk(), trackers)) events.push(e);
  return events;
}

/**
 * The CLI reports a Bash call of a few seconds as a task, with the description
 * the model wrote as the summary. That is no source for a number.
 */
it('translateStream — an agent that starts no subagent gets the events it always got', async () => {
  const description = 'Check that depth is 142.37';
  const task = { type: 'system', task_id: 'b1', tool_use_id: 'toolu_bash' };
  const own = (type: string, content: unknown[]) => ({ type, message: { content }, parent_tool_use_id: null });
  const state = (state: string) => ({ type: 'system', subtype: 'session_state_changed', state });
  const events = await collect([
    state('running'),
    { type: 'system', subtype: 'init', session_id: 's1' },
    own('assistant', [{ type: 'text', text: 'checking' }]),
    own('assistant', [{ type: 'tool_use', id: 'toolu_bash', name: 'Bash', input: { command: 'sleep 5', description } }]),
    { ...task, subtype: 'task_started', description, task_type: 'local_bash' },
    { ...task, subtype: 'task_notification', status: 'completed', summary: description },
    own('user', [{ type: 'tool_result', tool_use_id: 'toolu_bash', content: 'out' }]),
    { type: 'stream_event', event: { type: 'message_start' }, parent_tool_use_id: null },
    own('assistant', [{ type: 'text', text: 'done' }]),
    { type: 'result', subtype: 'success', is_error: false, result: 'done' },
    state('idle'),
  ]);

  expect(events.filter((e) => e.type === 'activity')).toHaveLength(9);
  expect(events.filter((e) => e.type !== 'activity')).toEqual([
    { type: 'init', continuation: 's1' },
    { type: 'assistant_text', text: 'checking' },
    { type: 'tool_use_start', id: 'toolu_bash' },
    { type: 'progress', message: description },
    { type: 'tool_use_end', id: 'toolu_bash', output: 'out' },
    { type: 'assistant_text', text: 'done' },
    { type: 'result', text: 'done', isError: false },
  ]);
});

it('translateStream — with a subagent, the CLI becoming idle is an event', async () => {
  const task = { type: 'system', task_id: 'a1', tool_use_id: 'toolu_agent', task_type: 'local_agent' };
  const events = await collect([
    { type: 'system', subtype: 'session_state_changed', state: 'running' },
    { type: 'system', subtype: 'status', status: 'requesting' },
    { ...task, subtype: 'task_started' },
    { type: 'system', subtype: 'session_state_changed', state: 'idle' },
  ]);
  expect(events).toEqual([{ type: 'activity' }, { type: 'activity' }, { type: 'idle' }]);
});

/**
 * PreCompact fires, then the SDK goes silent for however long summarizing a
 * 165k-token context takes — no events, no tool in flight. The tracker is
 * what lets the poll-loop tell that window apart from a wedged stream.
 */
describe('compaction tracker', () => {
  it('is idle until PreCompact fires', () => {
    const t = createCompactionTracker();
    expect(t.isBusy()).toBe(false);
  });

  it('reports busy from PreCompact until the next SDK message', () => {
    const t = createCompactionTracker();
    t.onPreCompact();
    expect(t.isBusy()).toBe(true);
    t.onMessage();
    expect(t.isBusy()).toBe(false);
  });

  it('re-arms for a second compaction in the same turn', () => {
    const t = createCompactionTracker();
    t.onPreCompact();
    t.onMessage();
    t.onPreCompact();
    expect(t.isBusy()).toBe(true);
  });
});

/**
 * A tool_use block in the stream is the model asking for a tool — not the tool
 * running. On 2026-10-02 Payne's stream stalled right after such a block: the
 * message never completed, nothing ran, and the watchdog took the block for a
 * running tool. The tracker reports only what the CLI actually executes:
 * PreToolUse opens a call, PostToolUse(Failure) or its tool_result closes it.
 */
describe('tool execution tracker', () => {
  it('nothing runs until PreToolUse', () => {
    expect(createToolExecutionTracker().isRunning()).toBe(false);
  });

  it('runs from PreToolUse to PostToolUse', () => {
    const t = createToolExecutionTracker();
    t.started('t1');
    expect(t.isRunning()).toBe(true);
    t.finished('t1');
    expect(t.isRunning()).toBe(false);
  });

  it('a subagent keeps the call open while its own tools come and go', () => {
    const t = createToolExecutionTracker();
    t.started('agent-1');
    t.started('inner-1');
    t.finished('inner-1');
    expect(t.isRunning()).toBe(true);
    t.finished('agent-1');
    expect(t.isRunning()).toBe(false);
  });

  it('a tool_result closes a call whose Post hook never came', () => {
    const t = createToolExecutionTracker();
    t.started('t1');
    t.onEvent({ type: 'tool_use_end', id: 't1' });
    expect(t.isRunning()).toBe(false);
  });

  describe('tools of a subagent', () => {
    const task = (subtype: string, task_id = 'sub-1') => ({ type: 'system', subtype, task_id });
    const result: ProviderEvent = { type: 'result', text: 'done' };

    it("outlive the parent's result, the parent's own do not", () => {
      const t = createToolExecutionTracker();
      t.onMessage(task('task_started'));
      t.started('inner', 'sub-1');
      t.started('own');
      t.onEvent(result);
      expect(t.isRunning()).toBe(true);
      t.finished('inner');
      expect(t.isRunning()).toBe(false);
    });

    it('end with the notification of their subagent when their own end got lost', () => {
      const t = createToolExecutionTracker();
      t.onMessage(task('task_started', 'sub-1'));
      t.onMessage(task('task_started', 'sub-2'));
      t.started('inner-1', 'sub-1');
      t.started('inner-2', 'sub-2');
      t.onEvent(result);
      t.onMessage(task('task_notification', 'sub-1'));
      expect(t.isRunning()).toBe(true);
      t.onMessage(task('task_notification', 'sub-2'));
      expect(t.isRunning()).toBe(false);
    });

    it('end with a task_updated that says the subagent is over, and only then', () => {
      for (const status of ['completed', 'failed', 'killed']) {
        const t = createToolExecutionTracker();
        t.onMessage(task('task_started'));
        t.started('inner', 'sub-1');
        for (const patch of [{ is_backgrounded: true }, { status: 'pending' }, { status: 'running' }]) {
          t.onMessage({ ...task('task_updated'), patch });
        }
        t.onEvent(result);
        expect(t.isRunning()).toBe(true);
        t.onMessage({ ...task('task_updated'), patch: { status } });
        expect(t.isRunning()).toBe(false);
      }
    });

    it('do not outlive the result when no notification is to come', () => {
      // A forked skill's tools name a subagent too, but older CLIs report no task for it.
      const t = createToolExecutionTracker();
      t.started('inner', 'fork-1');
      t.onEvent(result);
      expect(t.isRunning()).toBe(false);
    });
  });

  describe('subagents', () => {
    const started = { type: 'system', subtype: 'task_started', task_id: 'a1', tool_use_id: 'toolu_a1', task_type: 'local_agent' };
    const notified = { type: 'system', subtype: 'task_notification', task_id: 'a1', tool_use_id: 'toolu_a1', status: 'completed' };

    it('count when they start and work until their task is over, again when they are resumed', () => {
      const t = createToolExecutionTracker();
      expect(t.subagents()).toEqual({ seen: 0, working: 0 });
      t.onMessage(started);
      expect(t.subagents()).toEqual({ seen: 1, working: 1 });
      t.onMessage({ type: 'system', subtype: 'task_updated', task_id: 'a1', patch: { status: 'killed' } });
      t.onMessage({ ...notified, status: 'stopped' });
      expect(t.subagents()).toEqual({ seen: 1, working: 0 });
      t.onMessage({ ...started, tool_use_id: 'toolu_send_message' });
      expect(t.subagents()).toEqual({ seen: 2, working: 1 });
    });

    it('a notice about one that a restart cut off counts as well', () => {
      const t = createToolExecutionTracker();
      t.onMessage({ type: 'system', subtype: 'task_notification', task_id: 'a1', status: 'stopped' });
      expect(t.subagents()).toEqual({ seen: 1, working: 0 });
    });

    it('commands do not count, nor what the CLI starts without a call of the agent', () => {
      const t = createToolExecutionTracker();
      t.onMessage({ ...started, task_type: 'local_bash' });
      t.onMessage({ ...notified, status: 'stopped' });
      t.onMessage({ ...started, tool_use_id: undefined });
      expect(t.subagents()).toEqual({ seen: 0, working: 0 });
    });
  });

  it("the turn's result clears whatever is left", () => {
    const t = createToolExecutionTracker();
    t.started('t1');
    t.started('t2');
    t.onEvent({ type: 'result', text: 'done' });
    expect(t.isRunning()).toBe(false);
  });
});
