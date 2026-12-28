import { test, it, expect, describe } from 'bun:test';
import {
  createCompactionTracker,
  createSubagentReportTracker,
  createToolExecutionTracker,
  extractToolResultText,
  translateSdkMessage,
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

  it('falls back to the summary, which the parent reads too', () => {
    const r = createSubagentReportTracker();
    expect(r.onMessage(done('agent-1', 'depth 77.5'))).toEqual([
      { type: 'tool_use_end', id: 'agent-1', output: 'depth 77.5' },
    ]);
  });

  it("ignores the agent's own text and notifications without a call", () => {
    const r = createSubagentReportTracker();
    expect(r.onMessage(text('mine 33.5', null))).toEqual([]);
    expect(r.onMessage({ type: 'system', subtype: 'task_notification', summary: 'x' })).toEqual([]);
  });

  it('the gate accepts a number from the report and refuses one only the subagent has read', () => {
    const r = createSubagentReportTracker();
    const stream: unknown[] = [
      toolUse(),
      {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'inner', content: 'raw 142.37' }] },
        parent_tool_use_id: 'agent-1',
      },
      text('depth 77.5'),
      done('agent-1'),
    ];
    const grounding = new Set<string>();
    for (const m of stream) {
      const events: ProviderEvent[] = [...translateSdkMessage(m), ...r.onMessage(m)];
      for (const e of events) {
        if (e.type === 'tool_use_end' && e.output) for (const n of extractDataNumbers(e.output)) grounding.add(n);
      }
    }
    expect(gateOutboundText('<message to="owner">глубина 77.5</message>', grounding).grounded).toBe(true);
    expect(gateOutboundText('<message to="owner">глубина 142.37</message>', grounding).ungrounded).toEqual(['142.37']);
  });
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

  it("the turn's result clears whatever is left", () => {
    const t = createToolExecutionTracker();
    t.started('t1');
    t.started('t2');
    t.onEvent({ type: 'result', text: 'done' });
    expect(t.isRunning()).toBe(false);
  });
});
