import { describe, it, expect, beforeEach, afterEach, spyOn } from 'bun:test';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

import { initTestSessionDb, closeSessionDb, getInboundDb, getOutboundDb } from './db/connection.js';
import { getPendingMessages, markCompleted, markProcessing, type MessageInRow } from './db/messages-in.js';
import { getUndeliveredMessages, getUserFacingDispatchCount, resetUserFacingDispatch } from './db/messages-out.js';
import { formatMessages, extractRouting, type RoutingContext } from './formatter.js';
import {
  dispatchSystemReplies,
  partitionMessagesBySource,
  isAuthError,
  isTransientApiError,
  isWorkoutEventRow,
  isUnclaimedQuestionResponse,
  serveImageRequests,
  serveWorkoutStartRequests,
  dispatchResultText,
  dispatchCompleteBlocks,
  flushOpenBlock,
  buildRejectNudge,
  processQuery,
  liveWorkoutIdOf,
} from './poll-loop.js';
import { setCurrentLiveWorkout } from './current-batch.js';
import { createCompactionTracker, createToolExecutionTracker, translateStream } from './providers/claude.js';
import { MockProvider } from './providers/mock.js';
import type { AgentQuery, ProviderEvent } from './providers/types.js';
import { requestContextTool, onContextResponse } from './mcp-tools/request_context.js';
import { awaitingQuestionIds } from './mcp-tools/awaiting-questions.js';

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

function insertMessage(
  id: string,
  kind: string,
  content: object,
  opts?: { processAfter?: string; trigger?: 0 | 1; onWake?: 0 | 1 },
) {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, process_after, trigger, on_wake, content)
     VALUES (?, ?, datetime('now'), 'pending', ?, ?, ?, ?)`,
    )
    .run(id, kind, opts?.processAfter ?? null, opts?.trigger ?? 1, opts?.onWake ?? 0, JSON.stringify(content));
}

describe('formatter', () => {
  it('should format a single chat message', () => {
    insertMessage('m1', 'chat', { sender: 'John', text: 'Hello world' });
    const messages = getPendingMessages();
    const prompt = formatMessages(messages);
    expect(prompt).toContain('sender="John"');
    expect(prompt).toContain('Hello world');
  });

  it('should format multiple chat messages as XML block', () => {
    insertMessage('m1', 'chat', { sender: 'John', text: 'Hello' });
    insertMessage('m2', 'chat', { sender: 'Jane', text: 'Hi there' });
    const messages = getPendingMessages();
    const prompt = formatMessages(messages);
    expect(prompt).toContain('<messages>');
    expect(prompt).toContain('</messages>');
    expect(prompt).toContain('sender="John"');
    expect(prompt).toContain('sender="Jane"');
  });

  it('should format task messages', () => {
    insertMessage('m1', 'task', { prompt: 'Review open PRs' });
    const messages = getPendingMessages();
    const prompt = formatMessages(messages);
    expect(prompt).toContain('<task');
    expect(prompt).toContain('Review open PRs');
  });

  it('should format webhook messages', () => {
    insertMessage('m1', 'webhook', { source: 'github', event: 'push', payload: { ref: 'main' } });
    const messages = getPendingMessages();
    const prompt = formatMessages(messages);
    expect(prompt).toContain('<webhook');
    expect(prompt).toContain('source="github"');
    expect(prompt).toContain('event="push"');
  });

  it('should format system messages', () => {
    insertMessage('m1', 'system', { action: 'register_group', status: 'success', result: { id: 'ag-1' } });
    const messages = getPendingMessages();
    const prompt = formatMessages(messages);
    expect(prompt).toContain('<system_response');
    expect(prompt).toContain('action="register_group"');
  });

  it('should handle mixed kinds', () => {
    insertMessage('m1', 'chat', { sender: 'John', text: 'Hello' });
    insertMessage('m2', 'system', { action: 'test', status: 'ok', result: null });
    const messages = getPendingMessages();
    const prompt = formatMessages(messages);
    expect(prompt).toContain('sender="John"');
    expect(prompt).toContain('<system_response');
  });

  it('should escape XML in content', () => {
    insertMessage('m1', 'chat', { sender: 'A<B', text: 'x > y && z' });
    const messages = getPendingMessages();
    const prompt = formatMessages(messages);
    expect(prompt).toContain('A&lt;B');
    expect(prompt).toContain('x &gt; y &amp;&amp; z');
  });
});

describe('accumulate gate (trigger column)', () => {
  it('getPendingMessages returns both trigger=0 and trigger=1 rows', () => {
    // trigger=0 rides along as context, trigger=1 is the wake-eligible row.
    // The poll loop's gate depends on this data contract.
    insertMessage('m1', 'chat', { sender: 'A', text: 'chit chat' }, { trigger: 0 });
    insertMessage('m2', 'chat', { sender: 'B', text: 'actual mention' }, { trigger: 1 });
    const messages = getPendingMessages();
    expect(messages).toHaveLength(2);
    const byId = Object.fromEntries(messages.map((m) => [m.id, m]));
    expect(byId.m1.trigger).toBe(0);
    expect(byId.m2.trigger).toBe(1);
  });

  it('trigger=0-only batch: gate predicate `some(trigger===1)` is false', () => {
    insertMessage('m1', 'chat', { sender: 'A', text: 'noise' }, { trigger: 0 });
    insertMessage('m2', 'chat', { sender: 'B', text: 'more noise' }, { trigger: 0 });
    const messages = getPendingMessages();
    // This is the exact predicate the poll loop uses to skip accumulate-only
    // batches — gate should be false, so the loop sleeps without waking the agent.
    expect(messages.some((m) => m.trigger === 1)).toBe(false);
  });

  it('mixed batch: gate is true → loop proceeds, accumulated rows ride along', () => {
    insertMessage('m1', 'chat', { sender: 'A', text: 'earlier chatter' }, { trigger: 0 });
    insertMessage('m2', 'chat', { sender: 'B', text: 'the real mention' }, { trigger: 1 });
    const messages = getPendingMessages();
    expect(messages.some((m) => m.trigger === 1)).toBe(true);
    // Both messages are present for the formatter → agent sees the prior context.
    expect(messages.map((m) => m.id).sort()).toEqual(['m1', 'm2']);
  });

  it('trigger column defaults to 1 for legacy inserts without explicit value', () => {
    // The schema default is 1 (see src/db/schema.ts INBOUND_SCHEMA) — existing
    // rows / tests without the column set are effectively wake-eligible.
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, content)
         VALUES ('m1', 'chat', datetime('now'), 'pending', '{"text":"hi"}')`,
      )
      .run();
    const [msg] = getPendingMessages();
    expect(msg.trigger).toBe(1);
  });
});

describe('on_wake filtering', () => {
  it('first poll returns on_wake=1 messages', () => {
    insertMessage('m1', 'chat', { sender: 'system', text: 'Resuming.' }, { onWake: 1 });
    const messages = getPendingMessages(true);
    expect(messages).toHaveLength(1);
    expect(messages[0].id).toBe('m1');
  });

  it('subsequent polls skip on_wake=1 messages', () => {
    insertMessage('m1', 'chat', { sender: 'system', text: 'Resuming.' }, { onWake: 1 });
    const messages = getPendingMessages(false);
    expect(messages).toHaveLength(0);
  });

  it('normal messages returned regardless of isFirstPoll', () => {
    insertMessage('m1', 'chat', { sender: 'A', text: 'hello' });
    expect(getPendingMessages(true)).toHaveLength(1);

    // Reset: mark completed so we can re-test with a fresh message
    markCompleted(['m1']);
    insertMessage('m2', 'chat', { sender: 'A', text: 'hello again' });
    expect(getPendingMessages(false)).toHaveLength(1);
  });

  it('mixed batch: first poll returns both normal and on_wake messages', () => {
    insertMessage('m1', 'chat', { sender: 'A', text: 'user msg' });
    insertMessage('m2', 'chat', { sender: 'system', text: 'Resuming.' }, { onWake: 1 });
    const messages = getPendingMessages(true);
    expect(messages).toHaveLength(2);
    expect(messages.map((m) => m.id).sort()).toEqual(['m1', 'm2']);
  });

  it('mixed batch: subsequent poll returns only normal messages', () => {
    insertMessage('m1', 'chat', { sender: 'A', text: 'user msg' });
    insertMessage('m2', 'chat', { sender: 'system', text: 'Resuming.' }, { onWake: 1 });
    const messages = getPendingMessages(false);
    expect(messages).toHaveLength(1);
    expect(messages[0].id).toBe('m1');
  });

  it('on_wake defaults to 0 for inserts without explicit value', () => {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, content)
         VALUES ('m1', 'chat', datetime('now'), 'pending', '{"text":"hi"}')`,
      )
      .run();
    // Should be returned even on non-first poll (on_wake=0)
    expect(getPendingMessages(false)).toHaveLength(1);
  });
});

describe('routing', () => {
  it('should extract routing from messages', () => {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, thread_id, content)
       VALUES ('m1', 'chat', datetime('now'), 'pending', 'chan-123', 'discord', 'thread-456', '{"text":"hi"}')`,
      )
      .run();

    const messages = getPendingMessages();
    const routing = extractRouting(messages);
    expect(routing.platformId).toBe('chan-123');
    expect(routing.channelType).toBe('discord');
    expect(routing.threadId).toBe('thread-456');
    expect(routing.inReplyTo).toBe('m1');
  });
});

describe('origin metadata (from= attribute)', () => {
  function seedDestination(name: string, channelType: string, platformId: string): void {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES (?, ?, 'channel', ?, ?, NULL)`,
      )
      .run(name, name, channelType, platformId);
  }

  function insertWithRouting(id: string, kind: string, content: object, channelType: string | null, platformId: string | null): void {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, kind, timestamp, status, platform_id, channel_type, content)
         VALUES (?, ?, datetime('now'), 'pending', ?, ?, ?)`,
      )
      .run(id, kind, platformId, channelType, JSON.stringify(content));
  }

  it('chat message includes from= when destination matches', () => {
    seedDestination('discord-main', 'discord', 'chan-1');
    insertWithRouting('m1', 'chat', { sender: 'Alice', text: 'hi' }, 'discord', 'chan-1');
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).toContain('from="discord-main"');
  });

  it('chat message falls back to raw routing when no destination matches', () => {
    insertWithRouting('m1', 'chat', { sender: 'Alice', text: 'hi' }, 'telegram', 'chat-999');
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).toContain('from="unknown:telegram:chat-999"');
  });

  it('chat message omits from= when routing is null', () => {
    insertMessage('m1', 'chat', { sender: 'Alice', text: 'hi' });
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).not.toContain('from=');
  });

  it('task message includes from= when destination matches', () => {
    seedDestination('slack-ops', 'slack', 'C-OPS');
    insertWithRouting('t1', 'task', { prompt: 'check status' }, 'slack', 'C-OPS');
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).toContain('<task');
    expect(prompt).toContain('from="slack-ops"');
  });

  it('task message omits from= when routing is null', () => {
    insertMessage('t1', 'task', { prompt: 'check status' });
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).toContain('<task');
    expect(prompt).not.toContain('from=');
  });

  it('webhook message includes from= when destination matches', () => {
    seedDestination('github-ch', 'github', 'repo-1');
    insertWithRouting('w1', 'webhook', { source: 'github', event: 'push', payload: {} }, 'github', 'repo-1');
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).toContain('<webhook');
    expect(prompt).toContain('from="github-ch"');
  });

  it('system message includes from= when destination matches', () => {
    seedDestination('discord-main', 'discord', 'chan-1');
    insertWithRouting('s1', 'system', { action: 'test', status: 'ok', result: null }, 'discord', 'chan-1');
    const prompt = formatMessages(getPendingMessages());
    expect(prompt).toContain('<system_response');
    expect(prompt).toContain('from="discord-main"');
  });
});

describe('mock provider', () => {
  it('should produce init + result events', async () => {
    const provider = new MockProvider({}, (prompt) => `Echo: ${prompt}`);
    const query = provider.query({
      prompt: 'Hello',
      cwd: '/tmp',
    });

    const events: Array<{ type: string }> = [];
    setTimeout(() => query.end(), 50);

    for await (const event of query.events) {
      events.push(event);
    }

    const typed = events.filter((e) => e.type !== 'activity');
    expect(typed.length).toBeGreaterThanOrEqual(2);
    expect(typed[0].type).toBe('init');
    expect(typed[1].type).toBe('result');
    expect((typed[1] as { text: string }).text).toBe('Echo: Hello');
  });

  it('should handle push() during active query', async () => {
    const provider = new MockProvider({}, (prompt) => `Re: ${prompt}`);
    const query = provider.query({
      prompt: 'First',
      cwd: '/tmp',
    });

    const events: Array<{ type: string; text?: string }> = [];

    setTimeout(() => query.push('Second'), 30);
    setTimeout(() => query.end(), 60);

    for await (const event of query.events) {
      events.push(event);
    }

    const results = events.filter((e) => e.type === 'result');
    expect(results).toHaveLength(2);
    expect(results[0].text).toBe('Re: First');
    expect(results[1].text).toBe('Re: Second');
  });
});

describe('end-to-end with mock provider', () => {
  it('should read messages_in, process with mock provider, write messages_out', async () => {
    // Insert a chat message into inbound DB
    insertMessage('m1', 'chat', { sender: 'User', text: 'What is 2+2?' });

    // Read and process
    const messages = getPendingMessages();
    expect(messages).toHaveLength(1);

    const routing = extractRouting(messages);
    const prompt = formatMessages(messages);

    // Create mock provider and run query
    const provider = new MockProvider({}, () => 'The answer is 4');
    const query = provider.query({
      prompt,
      cwd: '/tmp',
    });

    // Process events — simulate what poll-loop does
    const { markProcessing } = await import('./db/messages-in.js');
    const { writeMessageOut } = await import('./db/messages-out.js');

    markProcessing(['m1']);

    setTimeout(() => query.end(), 50);

    for await (const event of query.events) {
      if (event.type === 'result' && event.text) {
        writeMessageOut({
          id: `out-${Date.now()}`,
          in_reply_to: routing.inReplyTo,
          kind: 'chat',
          platform_id: routing.platformId,
          channel_type: routing.channelType,
          thread_id: routing.threadId,
          content: JSON.stringify({ text: event.text }),
        });
      }
    }

    markCompleted(['m1']);

    // Verify: message was processed (not pending, acked in processing_ack)
    const processed = getPendingMessages();
    expect(processed).toHaveLength(0);

    // Verify: response was written to outbound DB
    const outMessages = getUndeliveredMessages();
    expect(outMessages).toHaveLength(1);
    expect(JSON.parse(outMessages[0].content).text).toBe('The answer is 4');
    expect(outMessages[0].in_reply_to).toBe('m1');
  });
});

describe('dispatchSystemReplies (ios-app context_response)', () => {
  it('consumes context_response rows and resolves the awaiting tool', async () => {
    // Stage 1: register a pending request via the tool. The tool writes
    // an envelope synchronously (we mock writeMessageOut to a no-op so
    // the bun:sqlite path isn't exercised) and returns a Promise we await.
    let requestId: string | null = null;
    const ctx = {
      session_id: 'sess-1',
      writeMessageOut: async (_sess: string, msg: { type: string; payload: Record<string, unknown> }) => {
        requestId = msg.payload.request_id as string;
      },
    };
    const pending = requestContextTool.handler({ fields: ['device'], timeout_ms: 5000 }, ctx as any);

    // Wait for the synchronous writeMessageOut microtask to flush.
    await new Promise((r) => setImmediate(r));
    expect(requestId).not.toBeNull();

    // Stage 2: simulate the host writing a `system` row carrying the
    // context_response. dispatchSystemReplies should consume it (returns
    // empty survivors) and resolve the tool's promise.
    const row = {
      id: 'sys-1',
      seq: 2,
      kind: 'system',
      timestamp: new Date().toISOString(),
      status: 'pending',
      process_after: null,
      recurrence: null,
      tries: 0,
      trigger: 1,
      platform_id: null,
      channel_type: null,
      thread_id: null,
      content: JSON.stringify({
        subtype: 'context_response',
        request_id: requestId,
        data: { device: { battery: 0.42 } },
      }),
    };
    const survivors = dispatchSystemReplies([row as any]);
    expect(survivors).toHaveLength(0);

    const result = await pending;
    expect(result).toEqual({ data: { device: { battery: 0.42 } }, errors: {} });
  });

  it('passes non-context_response system rows through unchanged', () => {
    const row = {
      id: 'sys-2',
      seq: 4,
      kind: 'system',
      timestamp: new Date().toISOString(),
      status: 'pending',
      process_after: null,
      recurrence: null,
      tries: 0,
      trigger: 1,
      platform_id: null,
      channel_type: null,
      thread_id: null,
      content: JSON.stringify({ action: 'something_else', status: 'ok', result: null }),
    };
    const survivors = dispatchSystemReplies([row as any]);
    expect(survivors).toHaveLength(1);
    expect(survivors[0].id).toBe('sys-2');
  });

  it('passes non-system rows through unchanged', () => {
    const row = {
      id: 'm-1',
      seq: 6,
      kind: 'chat',
      timestamp: new Date().toISOString(),
      status: 'pending',
      process_after: null,
      recurrence: null,
      tries: 0,
      trigger: 1,
      platform_id: null,
      channel_type: null,
      thread_id: null,
      content: JSON.stringify({ text: 'hi', sender: 'A' }),
    };
    const survivors = dispatchSystemReplies([row as any]);
    expect(survivors).toHaveLength(1);
    expect(survivors[0].kind).toBe('chat');
  });

  it('silently drops context_response for unknown request_id (late arrival)', () => {
    const row = {
      id: 'sys-3',
      seq: 8,
      kind: 'system',
      timestamp: new Date().toISOString(),
      status: 'pending',
      process_after: null,
      recurrence: null,
      tries: 0,
      trigger: 1,
      platform_id: null,
      channel_type: null,
      thread_id: null,
      content: JSON.stringify({
        subtype: 'context_response',
        request_id: 'never-existed',
        data: {},
      }),
    };
    // No exception thrown — onContextResponse is a no-op for unknown ids.
    const survivors = dispatchSystemReplies([row as any]);
    expect(survivors).toHaveLength(0);
  });

  // Reference unused imports so the import survives tree-shaking checks.
  it('onContextResponse export is callable', () => {
    expect(typeof onContextResponse).toBe('function');
  });
});

describe('isWorkoutEventRow (workout events reach the agent)', () => {
  const base = {
    id: 'x',
    seq: 1,
    timestamp: '2026-06-26T03:34:00Z',
    status: 'pending',
    process_after: null,
    recurrence: null,
    tries: 0,
    trigger: 1,
    platform_id: null,
    channel_type: null,
    thread_id: null,
    source_session_id: null,
  };

  it('true for a workout_event system row', () => {
    const row = { ...base, kind: 'system', content: JSON.stringify({ subtype: 'workout_event', event: 'workout_complete', payload: {} }) };
    expect(isWorkoutEventRow(row as MessageInRow)).toBe(true);
  });

  it('false for a context_response system row', () => {
    const row = { ...base, kind: 'system', content: JSON.stringify({ subtype: 'context_response', request_id: 'r' }) };
    expect(isWorkoutEventRow(row as MessageInRow)).toBe(false);
  });

  it('false for a chat row', () => {
    const row = { ...base, kind: 'chat', content: JSON.stringify({ text: 'hi' }) };
    expect(isWorkoutEventRow(row as MessageInRow)).toBe(false);
  });

  it('false for malformed system content', () => {
    const row = { ...base, kind: 'system', content: 'not json' };
    expect(isWorkoutEventRow(row as MessageInRow)).toBe(false);
  });

  it('the poll-loop system filter keeps workout_event but drops context_response', () => {
    const wk = { ...base, id: 'wk1', kind: 'system', content: JSON.stringify({ subtype: 'workout_event', event: 'workout_complete', payload: { workout_id: '2026-06-26' } }) };
    const ctx = { ...base, id: 'ctx1', kind: 'system', content: JSON.stringify({ subtype: 'context_response', request_id: 'never', data: {} }) };
    const chat = { ...base, id: 'c1', kind: 'chat', content: JSON.stringify({ text: 'hi' }) };
    const survivors = dispatchSystemReplies([wk, ctx, chat] as MessageInRow[]);
    // Mirror the exact filter expression the poll loop uses post-dispatch.
    const messages = survivors.filter((m) => m.kind !== 'system' || isWorkoutEventRow(m));
    const ids = messages.map((m) => m.id);
    expect(ids).toContain('wk1');
    expect(ids).toContain('c1');
    expect(ids).not.toContain('ctx1');
  });
});

// task-3b: a late ask_user_question answer (a tap after the tool's own
// timeout) used to be dropped forever — it matched neither isWorkoutEventRow
// nor dispatchSystemReplies's context_response case, so it fell out of every
// batch, was never marked completed, and the row sat `pending` permanently.
// See .superpowers/sdd/2026-08-13-greg-graded-risk-and-labels/task-3b-brief.md.
describe('isUnclaimedQuestionResponse (late ask_user_question answers reach the agent)', () => {
  const base = {
    id: 'x',
    seq: 1,
    timestamp: '2026-06-26T03:34:00Z',
    status: 'pending',
    process_after: null,
    recurrence: null,
    tries: 0,
    trigger: 1,
    platform_id: null,
    channel_type: null,
    thread_id: null,
    source_session_id: null,
  };

  // Defensive: awaitingQuestionIds is a module-level singleton shared by
  // every test in this process (mirrors the real container: one poll loop,
  // one Set, for its whole lifetime). A test that adds an id without this
  // cleanup would leak a claim into whichever test runs next.
  afterEach(() => {
    awaitingQuestionIds.clear();
  });

  it('true for a question_response row nobody is polling for', () => {
    const row = {
      ...base,
      kind: 'system',
      content: JSON.stringify({ type: 'question_response', questionId: 'q1', selectedOption: 'ok', title: 'T' }),
    };
    expect(isUnclaimedQuestionResponse(row as MessageInRow)).toBe(true);
  });

  it('false for the same row while its questionId is claimed (ask_user_question is still polling)', () => {
    awaitingQuestionIds.add('q1');
    const row = {
      ...base,
      kind: 'system',
      content: JSON.stringify({ type: 'question_response', questionId: 'q1', selectedOption: 'ok', title: 'T' }),
    };
    expect(isUnclaimedQuestionResponse(row as MessageInRow)).toBe(false);
  });

  it('releasing the claim un-suppresses the row — a claim cannot leak permanently', () => {
    const row = {
      ...base,
      kind: 'system',
      content: JSON.stringify({ type: 'question_response', questionId: 'q1', selectedOption: 'ok', title: 'T' }),
    };
    awaitingQuestionIds.add('q1');
    expect(isUnclaimedQuestionResponse(row as MessageInRow)).toBe(false);
    awaitingQuestionIds.delete('q1'); // what interactive.ts's `finally` does on every exit path
    expect(isUnclaimedQuestionResponse(row as MessageInRow)).toBe(true);
  });

  it('false for a workout_event system row (regression check: not a question_response)', () => {
    const row = {
      ...base,
      kind: 'system',
      content: JSON.stringify({ subtype: 'workout_event', event: 'workout_complete', payload: {} }),
    };
    expect(isUnclaimedQuestionResponse(row as MessageInRow)).toBe(false);
  });

  it('false for an ios-app context_response system row (regression check)', () => {
    const row = { ...base, kind: 'system', content: JSON.stringify({ subtype: 'context_response', request_id: 'r' }) };
    expect(isUnclaimedQuestionResponse(row as MessageInRow)).toBe(false);
  });

  it('false for a chat row', () => {
    const row = { ...base, kind: 'chat', content: JSON.stringify({ text: 'hi' }) };
    expect(isUnclaimedQuestionResponse(row as MessageInRow)).toBe(false);
  });

  it('false for malformed system content — must not throw', () => {
    const row = { ...base, kind: 'system', content: 'not json' };
    expect(isUnclaimedQuestionResponse(row as MessageInRow)).toBe(false);
  });

  it('the poll-loop system filter: unclaimed question_response passes, workout_event still passes, context_response still dropped', () => {
    const qr = {
      ...base,
      id: 'qr1',
      kind: 'system',
      content: JSON.stringify({ type: 'question_response', questionId: 'q-late', selectedOption: 'ok', title: 'Как проснулся?' }),
    };
    const wk = { ...base, id: 'wk1', kind: 'system', content: JSON.stringify({ subtype: 'workout_event', event: 'workout_complete', payload: { workout_id: '2026-06-26' } }) };
    const ctx = { ...base, id: 'ctx1', kind: 'system', content: JSON.stringify({ subtype: 'context_response', request_id: 'never', data: {} }) };
    const chat = { ...base, id: 'c1', kind: 'chat', content: JSON.stringify({ text: 'hi' }) };
    const survivors = dispatchSystemReplies([qr, wk, ctx, chat] as MessageInRow[]);
    // Mirror the exact filter expression the poll loop uses post-dispatch.
    const messages = survivors.filter(
      (m) => m.kind !== 'system' || isWorkoutEventRow(m) || isUnclaimedQuestionResponse(m),
    );
    const ids = messages.map((m) => m.id);
    expect(ids).toContain('qr1');
    expect(ids).toContain('wk1');
    expect(ids).toContain('c1');
    expect(ids).not.toContain('ctx1');
  });

  it('the same filter drops a question_response row while ask_user_question is still polling for it', () => {
    awaitingQuestionIds.add('q-inflight');
    const qr = {
      ...base,
      id: 'qr2',
      kind: 'system',
      content: JSON.stringify({ type: 'question_response', questionId: 'q-inflight', selectedOption: 'ok', title: 'T' }),
    };
    const chat = { ...base, id: 'c2', kind: 'chat', content: JSON.stringify({ text: 'hi' }) };
    const survivors = dispatchSystemReplies([qr, chat] as MessageInRow[]);
    const messages = survivors.filter(
      (m) => m.kind !== 'system' || isWorkoutEventRow(m) || isUnclaimedQuestionResponse(m),
    );
    const ids = messages.map((m) => m.id);
    expect(ids).not.toContain('qr2');
    expect(ids).toContain('c2');
  });
});

describe('partitionMessagesBySource', () => {
  function makeRow(over: Partial<MessageInRow>): MessageInRow {
    return {
      id: 'm',
      seq: 1,
      kind: 'chat',
      timestamp: new Date().toISOString(),
      status: 'pending',
      process_after: null,
      recurrence: null,
      tries: 0,
      trigger: 1,
      platform_id: null,
      channel_type: null,
      thread_id: null,
      content: '',
      source_session_id: null,
      ...over,
    };
  }

  it('keeps a homogeneous channel-side batch in one partition', () => {
    const rows = [
      makeRow({ id: 'a', channel_type: 'telegram', platform_id: 'telegram:1' }),
      makeRow({ id: 'b', channel_type: 'telegram', platform_id: 'telegram:1' }),
    ];
    const parts = partitionMessagesBySource(rows);
    expect(parts).toHaveLength(1);
    expect(parts[0].map((m) => m.id)).toEqual(['a', 'b']);
  });

  it('splits two a2a inbound rows that come from different source sessions', () => {
    // The Greg-loop case: Jarvis-iOS a2a (older) + Jarvis-Tg a2a (newer)
    // both landed before the agent woke. Each must be its own provider call.
    const rows = [
      makeRow({
        id: 'a2a-ios',
        channel_type: 'agent',
        platform_id: 'ag-jarvis',
        source_session_id: 'sess-jarvis-ios',
      }),
      makeRow({
        id: 'a2a-tg',
        channel_type: 'agent',
        platform_id: 'ag-jarvis',
        source_session_id: 'sess-jarvis-tg',
      }),
    ];
    const parts = partitionMessagesBySource(rows);
    expect(parts).toHaveLength(2);
    // Order preserved — oldest source first, so the iOS group leads.
    expect(parts[0][0].id).toBe('a2a-ios');
    expect(parts[1][0].id).toBe('a2a-tg');
  });

  it('separates two telegram threads on the same channel', () => {
    const rows = [
      makeRow({ id: 'a', channel_type: 'telegram', platform_id: 'telegram:1', thread_id: 't1' }),
      makeRow({ id: 'b', channel_type: 'telegram', platform_id: 'telegram:1', thread_id: 't2' }),
    ];
    const parts = partitionMessagesBySource(rows);
    expect(parts).toHaveLength(2);
  });

  it('returns the empty list for an empty input', () => {
    expect(partitionMessagesBySource([])).toEqual([]);
  });
});

describe('isAuthError', () => {
  it('matches 401/403 and auth phrases', () => {
    for (const m of [
      'Request failed: 401 Unauthorized',
      'HTTP 403 Forbidden',
      'authentication_error: invalid x-api-key',
      'invalid api key',
      'oauth token expired',
      'token rejected by upstream',
    ]) {
      expect(isAuthError(m)).toBe(true);
    }
  });

  it('does not match unrelated errors', () => {
    for (const m of [
      'ECONNREFUSED 127.0.0.1:3002',
      'stream stalled — response cut short',
      'rate limit exceeded',
      'no conversation found',
    ]) {
      expect(isAuthError(m)).toBe(false);
    }
  });
});

describe('serveImageRequests', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'ex-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('serves an image_blob for an existing file and consumes the request', () => {
    const bytes = Buffer.from([0x47, 0x49, 0x46, 0x38, 1, 2, 3]);
    writeFileSync(join(dir, 'zhim.gif'), bytes);
    insertMessage('ir1', 'system', { subtype: 'workout_event', event: 'image_request', payload: { slug: 'zhim' } });
    const survivors = serveImageRequests(getPendingMessages(), dir);
    expect(survivors.length).toBe(0);
    const out = getUndeliveredMessages();
    expect(out.length).toBe(1);
    const c = JSON.parse(out[0].content);
    expect(c.type).toBe('image_blob');
    expect(c.payload.slug).toBe('zhim');
    expect(c.payload.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(Buffer.from(c.payload.base64, 'base64')).toEqual(bytes);
  });

  it('prefers .gif over .jpg', () => {
    writeFileSync(join(dir, 'ex.jpg'), Buffer.from('JPGDATA'));
    writeFileSync(join(dir, 'ex.gif'), Buffer.from('GIF8DATA'));
    insertMessage('ir1', 'system', { subtype: 'workout_event', event: 'image_request', payload: { slug: 'ex' } });
    serveImageRequests(getPendingMessages(), dir);
    const c = JSON.parse(getUndeliveredMessages()[0].content);
    expect(Buffer.from(c.payload.base64, 'base64').toString()).toBe('GIF8DATA');
  });

  it('consumes but serves nothing when the file is missing', () => {
    insertMessage('ir1', 'system', { subtype: 'workout_event', event: 'image_request', payload: { slug: 'nope' } });
    const survivors = serveImageRequests(getPendingMessages(), dir);
    expect(survivors.length).toBe(0);
    expect(getUndeliveredMessages().length).toBe(0);
  });

  it('passes non-image_request workout events through untouched', () => {
    insertMessage('sl1', 'system', { subtype: 'workout_event', event: 'set_log', payload: {} });
    const survivors = serveImageRequests(getPendingMessages(), dir);
    expect(survivors.length).toBe(1);
    expect(getUndeliveredMessages().length).toBe(0);
  });
});

describe('a2a kind envelope (<message to="…" kind="…">)', () => {
  function seedAgentDest(name: string, agentGroupId: string): void {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES (?, ?, 'agent', NULL, NULL, ?)`,
      )
      .run(name, name, agentGroupId);
  }

  function seedChannelDest(name: string, channelType: string, platformId: string): void {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES (?, ?, 'channel', ?, ?, NULL)`,
      )
      .run(name, name, channelType, platformId);
  }

  const routing: RoutingContext = { platformId: null, channelType: null, threadId: null, inReplyTo: null };

  // Order by seq, NOT the timestamp `getUndeliveredMessages` sorts on:
  // `datetime('now')` has second granularity, so two sends inside one test tie
  // and "last" would be arbitrary. seq is unique and monotonic.
  function outRows(): Array<{ seq: number; content: string; channel_type: string | null; platform_id: string | null }> {
    return getOutboundDb()
      .prepare('SELECT seq, content, channel_type, platform_id FROM messages_out ORDER BY seq')
      .all() as Array<{ seq: number; content: string; channel_type: string | null; platform_id: string | null }>;
  }
  const outCount = (): number => outRows().length;
  const lastOut = () => outRows()[outRows().length - 1];

  beforeEach(() => {
    seedAgentDest('payne', 'ag-payne');
    seedChannelDest('family', 'telegram', 'tg-1');
  });

  it('lifts kind= into the outbound envelope for agent destinations', () => {
    dispatchResultText('<message to="payne" kind="set_log">{"reps":8}</message>', routing, new Set());
    expect(lastOut().content).toBe(JSON.stringify({ text: '{"reps":8}', a2a_kind: 'set_log' }));
  });

  it('defaults an omitted kind to text for agent destinations', () => {
    dispatchResultText('<message to="payne">норм</message>', routing, new Set());
    expect(lastOut().content).toBe(JSON.stringify({ text: 'норм', a2a_kind: 'text' }));
  });

  it('never writes kind for channel destinations', () => {
    dispatchResultText('<message to="family">Ужин в 8</message>', routing, new Set());
    expect(lastOut().content).toBe(JSON.stringify({ text: 'Ужин в 8' }));
  });

  it('never writes kind for channel destinations even when the agent supplies one', () => {
    // kind is an a2a concept. A channel adapter would render the JSON blob
    // verbatim, so a stray kind= must be dropped, not carried through.
    dispatchResultText('<message to="family" kind="set_log">Ужин в 8</message>', routing, new Set());
    expect(lastOut().content).toBe(JSON.stringify({ text: 'Ужин в 8' }));
  });

  it('accepts kind= before to=', () => {
    dispatchResultText('<message kind="ack" to="payne">ок</message>', routing, new Set());
    expect(lastOut().content).toBe(JSON.stringify({ text: 'ок', a2a_kind: 'ack' }));
  });

  it('routes an agent block to the target agent group, not a channel', () => {
    dispatchResultText('<message to="payne" kind="ack">ок</message>', routing, new Set());
    expect(lastOut().channel_type).toBe('agent');
    expect(lastOut().platform_id).toBe('ag-payne');
  });

  it('still ignores a <message> with no to= so the no-wrap nudge survives', () => {
    const r = dispatchResultText('<message kind="set_log">{"a":1}</message>', routing, new Set());
    expect(r.newlySent).toBe(0);
    expect(r.hasUnwrapped).toBe(true);
    expect(outCount()).toBe(0);
  });

  it('treats same body with different kind as different messages', () => {
    const dispatched = new Set<string>();
    dispatchResultText('<message to="payne" kind="set_log">{}</message>', routing, dispatched);
    dispatchResultText('<message to="payne" kind="ack">{}</message>', routing, dispatched);
    expect(outCount()).toBe(2);
  });

  it('still dedupes an identical (to, kind, body) triple', () => {
    const dispatched = new Set<string>();
    dispatchResultText('<message to="payne" kind="set_log">{}</message>', routing, dispatched);
    dispatchResultText('<message to="payne" kind="set_log">{}</message>', routing, dispatched);
    expect(outCount()).toBe(1);
  });

  it('drops a block addressed to an unknown destination', () => {
    const r = dispatchResultText('<message to="nobody" kind="ack">x</message>', routing, new Set());
    expect(r.newlySent).toBe(0);
    expect(outCount()).toBe(0);
    // A block WAS present, so this is not the unwrapped case.
    expect(r.hasUnwrapped).toBe(false);
  });

  it('streaming path lifts kind= and returns the unconsumed tail', () => {
    const { remainder } = dispatchCompleteBlocks(
      '<message to="payne" kind="set_log">{"reps":8}</message>trailing',
      routing,
      new Set(),
    );
    expect(lastOut().content).toBe(JSON.stringify({ text: '{"reps":8}', a2a_kind: 'set_log' }));
    expect(remainder).toBe('trailing');
  });

  it('streaming and result paths share dedupe keys — no double send', () => {
    // The poll loop hands the same Set to both. If the two paths built keys
    // differently, the result pass would re-send what streaming already sent.
    const dispatched = new Set<string>();
    const block = '<message to="payne" kind="set_log">{"reps":8}</message>';
    dispatchCompleteBlocks(block, routing, dispatched);
    const r = dispatchResultText(block, routing, dispatched);
    expect(r.newlySent).toBe(0);
    expect(outCount()).toBe(1);
  });
});

/**
 * Layer 1 of the a2a kind gate: an illegal block is never written to
 * messages_out, and the reject comes back so the caller can nudge the agent
 * in the same turn.
 *
 * The `a2a_kinds` column is what arms it. Every destination the host writes
 * today has it NULL (no agent.json exists yet), so these tests seed it by hand
 * to reach the armed branch at all — see the disarm test for the inert case.
 */
describe('a2a kind gate (layer 1 — container)', () => {
  /** Seed an agent destination, arming the gate when `kinds` is non-null. */
  function seedAgentDest(name: string, agentGroupId: string, kinds: string[] | null): void {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id, a2a_kinds)
         VALUES (?, ?, 'agent', NULL, NULL, ?, ?)`,
      )
      .run(name, name, agentGroupId, kinds === null ? null : JSON.stringify(kinds));
  }

  const routing: RoutingContext = { platformId: null, channelType: null, threadId: null, inReplyTo: null };
  const outCount = (): number =>
    (getOutboundDb().prepare('SELECT COUNT(*) AS n FROM messages_out').get() as { n: number }).n;

  describe('armed target (descriptor declares set_log)', () => {
    beforeEach(() => {
      seedAgentDest('payne', 'ag-payne', ['set_log']);
    });

    it('does not emit a block whose kind is undeclared', () => {
      const r = dispatchResultText('<message to="payne" kind="bogus">x</message>', routing, new Set());
      expect(outCount()).toBe(0);
      expect(r.newlySent).toBe(0);
    });

    it('reports an undeclared kind as a reject for the caller to nudge', () => {
      const r = dispatchResultText('<message to="payne" kind="bogus">x</message>', routing, new Set());
      expect(r.rejects).toEqual([{ to: 'payne', kind: 'bogus', code: 'unknown_kind', legal: ['set_log'] }]);
    });

    it('still emits a declared kind', () => {
      // Guards the inverse mutation: a gate that rejects everything once armed
      // would pass the test above and silence the agent entirely.
      const r = dispatchResultText('<message to="payne" kind="set_log">{"reps":8}</message>', routing, new Set());
      expect(outCount()).toBe(1);
      expect(r.rejects).toEqual([]);
    });

    it('does not emit a JSON-object body sent with no kind=', () => {
      // The forgotten-attribute case: a structured payload must not sail
      // through as prose.
      const r = dispatchResultText('<message to="payne">{"reps":8}</message>', routing, new Set());
      expect(outCount()).toBe(0);
      expect(r.rejects).toEqual([{ to: 'payne', kind: null, code: 'unmarked_json', legal: ['set_log'] }]);
    });

    it('still emits prose sent with no kind=', () => {
      // `text` is legal without being declared. Without this, the test above
      // would also pass a gate that bounced every kind-less block.
      const r = dispatchResultText('<message to="payne">норм</message>', routing, new Set());
      expect(outCount()).toBe(1);
      expect(r.rejects).toEqual([]);
    });

    it('gates the streaming path too, and still returns the unconsumed tail', () => {
      const { remainder, rejects } = dispatchCompleteBlocks(
        '<message to="payne" kind="bogus">x</message>trailing',
        routing,
        new Set(),
      );
      expect(outCount()).toBe(0);
      expect(rejects).toEqual([{ to: 'payne', kind: 'bogus', code: 'unknown_kind', legal: ['set_log'] }]);
      expect(remainder).toBe('trailing');
    });

    it('reports every rejected block in one turn, not just the first', () => {
      const r = dispatchResultText(
        '<message to="payne" kind="bogus">x</message><message to="payne" kind="worse">y</message>',
        routing,
        new Set(),
      );
      expect(outCount()).toBe(0);
      expect(r.rejects.map((x) => x.kind)).toEqual(['bogus', 'worse']);
    });
  });

  it('emits normally when the target has no descriptor (gate disarmed)', () => {
    // SHIP-INERT. This is the state of every agent in the wild right now:
    // a2a_kinds NULL → legalKinds null → nothing is gated.
    //
    // Honest note on killability: deleting the gate entirely would NOT fail
    // this test. It exists to kill a different, specific mutation —
    // `dest.a2aKinds ?? []` in place of `?? null`, which would arm every
    // un-migrated agent and bounce all live structured traffic. Verified by
    // running that mutation against this test.
    seedAgentDest('payne', 'ag-payne', null);
    const r = dispatchResultText('<message to="payne" kind="anything">{"reps":8}</message>', routing, new Set());
    expect(outCount()).toBe(1);
    expect(r.rejects).toEqual([]);
  });

  it('emits normally when the target declares no kinds but the body is prose', () => {
    // `[]` is NOT null: descriptor present, declares nothing → text-only, ARMED.
    seedAgentDest('greg', 'ag-greg', []);
    const r = dispatchResultText('<message to="greg">как дела</message>', routing, new Set());
    expect(outCount()).toBe(1);
    expect(r.rejects).toEqual([]);
  });

  it('bounces a declared-nothing target when the body is structured', () => {
    // The `[]`-arms-text-only contract, from the other side.
    seedAgentDest('greg', 'ag-greg', []);
    const r = dispatchResultText('<message to="greg" kind="set_log">{}</message>', routing, new Set());
    expect(outCount()).toBe(0);
    expect(r.rejects).toEqual([{ to: 'greg', kind: 'set_log', code: 'unknown_kind', legal: [] }]);
  });

  it('never gates a channel destination, even one carrying kinds', () => {
    // The host writes a2a_kinds NULL for every channel row, so the
    // `type === 'agent'` guard is currently belt-and-braces. This seeds the
    // unreal state on purpose: it is the only way to prove the guard is what
    // keeps channels out of the gate, and it pins the invariant against a
    // future projection change that starts writing kinds onto channel rows —
    // which without the guard would bounce every JSON-bodied channel message.
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id, a2a_kinds)
         VALUES ('family', 'family', 'channel', 'telegram', 'tg-1', NULL, '["set_log"]')`,
      )
      .run();
    const r = dispatchResultText('<message to="family">{"raw":"json"}</message>', routing, new Set());
    expect(outCount()).toBe(1);
    expect(r.rejects).toEqual([]);
  });

  it('reports an unknown destination as a reject instead of dropping it silently', () => {
    const r = dispatchResultText('<message to="nobody" kind="ack">x</message>', routing, new Set());
    expect(outCount()).toBe(0);
    expect(r.rejects).toEqual([{ to: 'nobody', kind: 'ack', code: 'unknown_destination' }]);
  });

  it('reports an unknown destination from the streaming path too', () => {
    const { rejects } = dispatchCompleteBlocks('<message to="nobody">x</message>', routing, new Set());
    expect(rejects).toEqual([{ to: 'nobody', kind: null, code: 'unknown_destination' }]);
  });
});

describe('buildRejectNudge', () => {
  it('names the destination, the offending kind, and the legal list', () => {
    const nudge = buildRejectNudge([{ to: 'payne', kind: 'bogus', code: 'unknown_kind', legal: ['set_log', 'ack'] }]);
    expect(nudge).toContain('to="payne"');
    expect(nudge).toContain('kind="bogus"');
    // `text` is always legal and never declared, so it is appended, not stored.
    expect(nudge).toContain('set_log, ack, text');
  });

  it('tells the agent a structured body needs a kind', () => {
    const nudge = buildRejectNudge([{ to: 'payne', kind: null, code: 'unmarked_json', legal: ['set_log'] }]);
    expect(nudge).toContain('to="payne"');
    expect(nudge).toContain('kind=');
    expect(nudge).not.toContain('Легальные:'); // an unmarked body has no kind to list against
  });

  it('says the destination does not exist for an unknown-destination reject', () => {
    const nudge = buildRejectNudge([{ to: 'nobody', kind: null, code: 'unknown_destination' }]);
    expect(nudge).toContain('to="nobody"');
    expect(nudge).toContain('нет');
  });

  it('describes every reject in a single nudge', () => {
    const nudge = buildRejectNudge([
      { to: 'payne', kind: 'bogus', code: 'unknown_kind', legal: ['set_log'] },
      { to: 'nobody', kind: null, code: 'unknown_destination' },
    ]);
    expect(nudge).toContain('to="payne"');
    expect(nudge).toContain('to="nobody"');
    // One <system> wrapper for the whole turn, not one per reject.
    expect(nudge.match(/<system>/g)).toHaveLength(1);
  });

  it('degrades to text-only when a kind reject carries no legal list', () => {
    const nudge = buildRejectNudge([{ to: 'payne', kind: 'bogus', code: 'unknown_kind' }]);
    expect(nudge).toContain('Легальные: text.');
  });
});

/**
 * `turnRejects` is turn-scoped: the streaming path accumulates rejects across a
 * turn's many assistant_text events so that ONE nudge at `result` covers them
 * all. That makes clearing it at every turn boundary load-bearing — a reject
 * that outlives its turn gets reported against someone else's output.
 *
 * Driven through `processQuery` with a hand-rolled AgentQuery: the accumulator
 * is a local, so the exported dispatch helpers cannot reach it.
 */
describe('processQuery turn-scoped rejects', () => {
  const routing: RoutingContext = { platformId: null, channelType: null, threadId: null, inReplyTo: null };

  function seedAgentDest(name: string, agentGroupId: string): void {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES (?, ?, 'agent', NULL, NULL, ?)`,
      )
      .run(name, name, agentGroupId);
  }

  /** Replays a canned event script and records everything pushed back in. */
  function fakeQuery(events: ProviderEvent[]): { query: AgentQuery; pushes: string[] } {
    const pushes: string[] = [];
    return {
      pushes,
      query: {
        push: (message: string) => {
          pushes.push(message);
        },
        end: () => {},
        abort: () => {},
        events: {
          async *[Symbol.asyncIterator]() {
            for (const e of events) yield e;
          },
        },
      },
    };
  }

  it('does not report a previous turn reject in this turn nudge (result with no text)', async () => {
    // REGRESSION. providers/claude.ts yields `text: null` for error_max_turns
    // and error_during_execution, and the flush lived inside `if (event.text)`.
    // So turn 1's reject was never cleared, and turn 2 — whose own output was
    // fine — got nudged to re-send a block IT never wrote, to a destination it
    // never named. Reachable without any descriptor: unknown_destination.
    seedAgentDest('payne', 'ag-payne');
    const { query, pushes } = fakeQuery([
      { type: 'init', continuation: 'c1' },
      { type: 'assistant_text', text: '<message to="nobody">x</message>' },
      { type: 'result', text: null },
      { type: 'assistant_text', text: '<message to="payne">ок</message>' },
      { type: 'result', text: '<message to="payne">ок</message>' },
    ]);

    await processQuery(query, routing, [], 'mock');

    expect(pushes.join('\n')).not.toContain('nobody');
  });

  it('still nudges for a block rejected in the same turn', async () => {
    // Inverse-mutation guard: clearing turnRejects before the flush instead of
    // after would pass the test above while silently killing the nudge.
    const { query, pushes } = fakeQuery([
      { type: 'init', continuation: 'c1' },
      { type: 'assistant_text', text: '<message to="nobody">x</message>' },
      { type: 'result', text: '<message to="nobody">x</message>' },
    ]);

    await processQuery(query, routing, [], 'mock');

    expect(pushes.join('\n')).toContain('nobody');
  });
});

/**
 * `dispatchedKeys` is the (to, kind, body) dedupe shared by the streaming path
 * and the `result.text` path that closes the turn. Its whole job is intra-turn:
 * the aggregated result text re-contains the blocks the stream already emitted.
 * Once the result is handled that job is discharged, so the set must not
 * outlive the turn — a follow-up turn is allowed to repeat any block: a status
 * ping, a "done" confirmation, a re-sent ack.
 *
 * messages-out.ts enforces a SECOND, unrelated dedupe (DEDUP_WINDOW_SECONDS =
 * 90) that these tests must not accidentally measure. That one is deliberately
 * time-bounded and cross-process, and it is why this leak was survivable: it
 * masks any repeat inside 90s, so `dispatchedKeys` only ever bit repeats
 * further apart than that — exactly where a repeat is legitimate. `ageOutbound`
 * below takes it out of the picture so these tests can only fail on the set
 * under test.
 */
describe('processQuery turn-scoped dispatch dedupe', () => {
  const routing: RoutingContext = { platformId: null, channelType: null, threadId: null, inReplyTo: null };

  const outCount = (): number =>
    (getOutboundDb().prepare('SELECT COUNT(*) AS n FROM messages_out').get() as { n: number }).n;

  function seedAgentDest(name: string, agentGroupId: string): void {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES (?, ?, 'agent', NULL, NULL, ?)`,
      )
      .run(name, name, agentGroupId);
  }

  /** Ages every messages_out row past the 90s window messages-out.ts enforces. */
  function ageOutbound(): void {
    getOutboundDb()
      .prepare(`UPDATE messages_out SET timestamp = datetime('now', '-1 hour')`)
      .run();
  }

  /** Replays a canned script; a function entry runs in between two events. */
  function fakeQuery(script: Array<ProviderEvent | (() => void)>): AgentQuery {
    return {
      push: () => {},
      end: () => {},
      abort: () => {},
      events: {
        async *[Symbol.asyncIterator]() {
          for (const step of script) {
            if (typeof step === 'function') step();
            else yield step;
          }
        },
      },
    };
  }

  const BLOCK = '<message to="payne">готово</message>';

  it('delivers an identical block in a follow-up turn after a result with no text', async () => {
    // REGRESSION. providers/claude.ts yields `text: null` for error_max_turns
    // and error_during_execution, and both resets lived inside `if (event.text)`.
    // So turn 1's keys survived it, and turn 2's byte-identical confirmation was
    // deduped against a turn that had already ended — never written to
    // messages_out, never delivered, and no log line to say so.
    seedAgentDest('payne', 'ag-payne');
    const query = fakeQuery([
      { type: 'init', continuation: 'c1' },
      { type: 'assistant_text', text: BLOCK },
      { type: 'result', text: null },
      // The follow-up push lands minutes later, as it does on a query kept
      // alive by a trickle of user messages. Without this the messages_out
      // window would suppress turn 2 no matter what dispatchedKeys did.
      ageOutbound,
      { type: 'assistant_text', text: BLOCK },
      { type: 'result', text: BLOCK },
    ]);

    await processQuery(query, routing, [], 'mock');

    expect(outCount()).toBe(2);
  });

  it('does not re-send a streamed block from the result text of the same turn', async () => {
    // Inverse-mutation guard: clearing the set BEFORE the result-side dispatch
    // instead of after would pass the test above while double-sending every
    // block the stream had already delivered. Aged so that dispatchedKeys is
    // the only thing that can hold the second write back.
    seedAgentDest('payne', 'ag-payne');
    const query = fakeQuery([
      { type: 'init', continuation: 'c1' },
      { type: 'assistant_text', text: BLOCK },
      ageOutbound,
      { type: 'result', text: BLOCK },
    ]);

    await processQuery(query, routing, [], 'mock');

    expect(outCount()).toBe(1);
  });
});

/**
 * The silent-delivery-failure the field reported (payne, sess-…-n41swm): the
 * model opened a <message> block, streamed a partial body, called a tool
 * mid-message, then the turn ended with `result` text:null and the block was
 * never closed. dispatchCompleteBlocks can only extract a CLOSED block, so the
 * unclosed one sat in streamBuffer and was discarded — the user got nothing —
 * while markCompleted ran unconditionally, so the inbound row read `completed`
 * (tries=0) and never retried.
 */
describe('processQuery — silent-delivery-failure recovery', () => {
  const routing: RoutingContext = { platformId: 'tg-1', channelType: 'telegram', threadId: null, inReplyTo: null };

  function seedChannelDest(name: string, channelType: string, platformId: string): void {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES (?, ?, 'channel', ?, ?, NULL)`,
      )
      .run(name, name, channelType, platformId);
  }

  function fakeQuery(events: ProviderEvent[]): AgentQuery {
    return {
      push: () => {},
      end: () => {},
      abort: () => {},
      events: {
        async *[Symbol.asyncIterator]() {
          for (const e of events) yield e;
        },
      },
    };
  }

  function ackStatus(id: string): string | undefined {
    return (
      getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as
        | { status: string }
        | undefined
    )?.status;
  }

  const outRows = () =>
    getOutboundDb().prepare('SELECT content FROM messages_out ORDER BY seq').all() as Array<{ content: string }>;

  beforeEach(() => {
    seedChannelDest('family', 'telegram', 'tg-1');
  });

  it('flushes an unclosed <message> block stranded by an empty result', async () => {
    const { markProcessing } = await import('./db/messages-in.js');
    markProcessing(['m1']);
    const query = fakeQuery([
      { type: 'init', continuation: 'c1' },
      { type: 'assistant_text', text: '<message to="family">1. Разминка\n2. Присед' },
      { type: 'tool_use_start', id: 't1' },
      { type: 'tool_use_end', id: 't1', output: '' },
      { type: 'result', text: null },
    ]);

    const result = await processQuery(query, routing, ['m1'], 'mock');

    const rows = outRows();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].content).text).toBe('1. Разминка\n2. Присед');
    // The partial answer reached the user, so completing the batch is correct.
    expect(result.deliveryFailure).toBeFalsy();
    expect(ackStatus('m1')).toBe('completed');
  });

  it('leaves the batch un-acked for host retry when a turn delivers nothing', async () => {
    // Empty result AND nothing deliverable in the buffer (bare scratchpad, no
    // <message> wrapper). Completing it strands the user in silence with no
    // retry; leaving it 'processing' lets host-sweep re-wake a fresh turn.
    const { markProcessing } = await import('./db/messages-in.js');
    markProcessing(['m1']);
    const query = fakeQuery([
      { type: 'init', continuation: 'c1' },
      { type: 'assistant_text', text: 'Думаю над ответом, но забыл обёртку.' },
      { type: 'result', text: null },
    ]);

    const result = await processQuery(query, routing, ['m1'], 'mock');

    expect(outRows()).toHaveLength(0);
    expect(result.deliveryFailure).toBe(true);
    expect(ackStatus('m1')).toBe('processing');
  });

  it('completes a genuine no-op turn (empty result, no streamed text)', async () => {
    // Regression guard: a turn that produced no text at all (agent decided no
    // reply is needed, e.g. an a2a ack) must still complete — not retry.
    const { markProcessing } = await import('./db/messages-in.js');
    markProcessing(['m1']);
    const query = fakeQuery([
      { type: 'init', continuation: 'c1' },
      { type: 'result', text: null },
    ]);

    const result = await processQuery(query, routing, ['m1'], 'mock');

    expect(outRows()).toHaveLength(0);
    expect(result.deliveryFailure).toBeFalsy();
    expect(ackStatus('m1')).toBe('completed');
  });

  it('leaves the batch un-acked when the factuality gate bounces then hits a transient error', async () => {
    // The field loss (scrooge, sess-…-lnmvwi): gateOn. A result with an
    // ungrounded number BOUNCES (re-query, nothing delivered yet). A transient
    // API error surfaces on the re-query. Completion must NOT have raced ahead
    // of delivery — the batch stays 'processing' so host-sweep retries and the
    // (already-generated) reply is regenerated, not silently dropped. The bug:
    // markCompleted fired on the FIRST result, before the gate verdict, so the
    // row read 'completed' while the runner logged "left un-acked" and no reply
    // ever reached the user.
    const { markProcessing } = await import('./db/messages-in.js');
    markProcessing(['m1']);
    const ungrounded = '<message to="family">T-Bank накопительный: 4088500 ₽</message>';
    const query = fakeQuery([
      { type: 'init', continuation: 'c1' },
      { type: 'assistant_text', text: ungrounded },
      { type: 'result', text: ungrounded }, // ungrounded 4088500 → gate bounces, re-query
      { type: 'result', text: 'API Error: 529 overloaded' }, // transient on the re-query
    ]);

    const result = await processQuery(query, routing, ['m1'], 'mock', true, new Set(), 1, []);

    expect(outRows()).toHaveLength(0); // gate suppressed the ungrounded block; nothing delivered
    expect(result.transientError).toBe(true);
    expect(ackStatus('m1')).toBe('processing'); // un-acked → host retries, reply not lost
  });

  it('delivers and completes when the gate bounces then the corrected reply is grounded', async () => {
    // The positive half of the deferral: once the gate lets a corrected reply
    // through, delivery AND completion must happen. Guards that moving
    // markCompleted off the first result did not strand a legitimately-delivered
    // gated turn as 'processing' (processQuery returns before the outer
    // safety-net, so completion must come from the delivery site itself).
    const { markProcessing } = await import('./db/messages-in.js');
    markProcessing(['m1']);
    const query = fakeQuery([
      { type: 'init', continuation: 'c1' },
      { type: 'assistant_text', text: '<message to="family">Итого 4088500 ₽</message>' },
      { type: 'result', text: '<message to="family">Итого 4088500 ₽</message>' }, // ungrounded → bounce
      { type: 'result', text: '<message to="family">Проверил по выписке — всё сходится</message>' }, // grounded
    ]);

    const result = await processQuery(query, routing, ['m1'], 'mock', true, new Set(), 1, []);

    const rows = outRows();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].content).text).toBe('Проверил по выписке — всё сходится');
    expect(result.transientError).toBeFalsy();
    expect(ackStatus('m1')).toBe('completed');
  });

  it('tells the agent a bounced reply never reached the user', async () => {
    // Jarvis, 2026-09-27: the gate held a 5.6k-char answer over one ungrounded
    // number and asked for a re-send without saying the answer was never
    // delivered. The agent took the bounce for a fact-check of a message the user
    // had already read: it tried edit_message on its last DELIVERED bubble (the
    // "context reset" notice — refused), then sent only "Поправка по цифрам…
    // остальные выводы без изменений". The answer itself never arrived.
    const { markProcessing } = await import('./db/messages-in.js');
    markProcessing(['m1']);
    const pushed: string[] = [];
    const query = fakeQuery([
      { type: 'init', continuation: 'c1' },
      { type: 'assistant_text', text: '<message to="family">Итого 4088500 ₽</message>' },
      { type: 'result', text: '<message to="family">Итого 4088500 ₽</message>' }, // ungrounded → bounce
      { type: 'result', text: '<message to="family">Проверил по выписке — всё сходится</message>' },
    ]);
    query.push = (message: string) => pushed.push(message);

    await processQuery(query, routing, ['m1'], 'mock', true, new Set(), 1, []);

    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toContain('NOT delivered');
    expect(pushed[0]).toContain('the user has seen none of it');
    expect(pushed[0]).toContain('COMPLETE corrected reply');
    expect(pushed[0]).toContain('not edit_message');
  });
});

/**
 * `flushOpenBlock` is the salvage primitive shared by all three turn-end call
 * sites (empty-result branch + both idle-watchdog paths). It recovers the body
 * of an UNCLOSED <message to="…"> block — the one shape dispatchCompleteBlocks
 * cannot, and the exact shape that stranded the reported reply.
 */
describe('flushOpenBlock (unclosed-block salvage)', () => {
  const routing: RoutingContext = { platformId: null, channelType: null, threadId: null, inReplyTo: null };

  function seedChannelDest(name: string): void {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES (?, ?, 'channel', 'telegram', 'tg-1', NULL)`,
      )
      .run(name, name);
  }

  const outRows = () =>
    getOutboundDb().prepare('SELECT content FROM messages_out ORDER BY seq').all() as Array<{ content: string }>;

  beforeEach(() => seedChannelDest('family'));

  it('dispatches the body of an unclosed <message> block', () => {
    const sent = flushOpenBlock('<message to="family">частичный ответ', routing, new Set());
    expect(sent).toBe(true);
    const rows = outRows();
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].content).text).toBe('частичный ответ');
  });

  it('returns false and sends nothing for a whitespace-only body', () => {
    expect(flushOpenBlock('<message to="family">   \n  ', routing, new Set())).toBe(false);
    expect(outRows()).toHaveLength(0);
  });

  it('returns false for an unknown destination', () => {
    expect(flushOpenBlock('<message to="nobody">hi', routing, new Set())).toBe(false);
    expect(outRows()).toHaveLength(0);
  });

  it('returns false for bare text with no opening tag', () => {
    expect(flushOpenBlock('just thinking, no wrapper', routing, new Set())).toBe(false);
    expect(outRows()).toHaveLength(0);
  });

  it('returns false for a half-open tag with no closing >', () => {
    // The tag itself is still streaming (`<message to="fam` — no `>` yet); there
    // is no parseable block to salvage.
    expect(flushOpenBlock('<message to="family"', routing, new Set())).toBe(false);
    expect(outRows()).toHaveLength(0);
  });

  it('skips a block already in the dispatched set (no double-send)', () => {
    const dispatched = new Set<string>();
    expect(flushOpenBlock('<message to="family">один', routing, dispatched)).toBe(true);
    // Same (to, kind, body) key — a re-flush must not send it twice.
    expect(flushOpenBlock('<message to="family">один', routing, dispatched)).toBe(false);
    expect(outRows()).toHaveLength(1);
  });
});

/**
 * A usage limit reaches the poll-loop as harness output wearing the agent's
 * voice. Production, jarvis mid-cron (logs/containers.log):
 *
 *   [poll-loop] Assistant text (53 chars): You've hit your limit · resets 9:50pm
 *   [poll-loop] [scratchpad] You've hit your limit · resets 9:50pm
 *   [poll-loop] WARNING: agent output had no <message to="..."> blocks — nothing was sent
 *   …identical block again — the nudge burned a second turn against the limit…
 *   [poll-loop] Completed 1 message(s)
 *
 * The owner was told nothing. The wrap rule — built to stop the agent leaking
 * scratchpad — silenced a notice the agent never wrote and could not re-wrap.
 *
 * Delivery needs no API call (container writes messages_out, host delivers), so
 * a rate-limited agent can still report. These drive `processQuery` with the
 * `harness_error` event providers/claude.ts now yields for it.
 */
describe('processQuery — harness errors', () => {
  const LIMIT_TEXT = "You've hit your limit · resets 9:50pm (Asia/Makassar)";
  const routing: RoutingContext = { platformId: null, channelType: null, threadId: null, inReplyTo: null };

  function fakeQuery(events: ProviderEvent[]): { query: AgentQuery; pushes: string[] } {
    const pushes: string[] = [];
    return {
      pushes,
      query: {
        push: (message: string) => {
          pushes.push(message);
        },
        end: () => {},
        abort: () => {},
        events: {
          async *[Symbol.asyncIterator]() {
            for (const e of events) yield e;
          },
        },
      },
    };
  }

  function seedChannelDest(name: string, channelType: string, platformId: string): void {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES (?, ?, 'channel', ?, ?, NULL)`,
      )
      .run(name, name, channelType, platformId);
  }

  function seedSessionRouting(channelType: string, platformId: string, threadId: string | null): void {
    getInboundDb()
      .prepare(`INSERT INTO session_routing (id, channel_type, platform_id, thread_id) VALUES (1, ?, ?, ?)`)
      .run(channelType, platformId, threadId);
  }

  /** The exact production shape: harness error, then a result echoing its text. */
  function limitTurn(): ProviderEvent[] {
    return [
      { type: 'init', continuation: 'c1' },
      { type: 'harness_error', code: 'rate_limit', text: LIMIT_TEXT },
      { type: 'result', text: LIMIT_TEXT },
    ];
  }

  it('delivers the notice with the SDK text verbatim', async () => {
    seedChannelDest('casa', 'telegram', 'chat-1');
    const { query } = fakeQuery(limitTurn());

    await processQuery(query, routing, [], 'mock');

    const rows = getUndeliveredMessages();
    expect(rows).toHaveLength(1);
    const content = JSON.parse(rows[0].content);
    // Verbatim: the reset time exists nowhere else — not in the code, not in
    // any other event. Truncating or paraphrasing it loses the only fact the
    // owner needs.
    expect(content.text).toContain(LIMIT_TEXT);
    expect(rows[0].kind).toBe('chat');
  });

  it('marks the notice as not-the-agent-speaking', async () => {
    seedChannelDest('casa', 'telegram', 'chat-1');
    const { query } = fakeQuery(limitTurn());

    await processQuery(query, routing, [], 'mock');

    const content = JSON.parse(getUndeliveredMessages()[0].content);
    // `sender: 'system'` is the established marker for host/harness-authored
    // content (container-restart.ts, approvals/primitive.ts). It also carries
    // real weight: the host's a2a gate passes system notes unconditionally
    // (agent-route.ts checkA2aKind) and stampSenderIdentity won't overwrite it
    // with the sending agent's name.
    expect(content.sender).toBe('system');
    // And visibly so, for a human reading the chat.
    expect(content.text).not.toBe(LIMIT_TEXT);
    expect(content.text.toLowerCase()).toContain('system notice');
  });

  it('delivers as user-facing, not a status ping', async () => {
    // Status rows are excluded by isUserFacing (messages-out.ts) and never
    // reach the owner. The whole bug is the owner not being told.
    seedChannelDest('casa', 'telegram', 'chat-1');
    const { query } = fakeQuery(limitTurn());

    await processQuery(query, routing, [], 'mock');

    expect(getUndeliveredMessages()[0].content).not.toContain('"type":"status"');
  });

  it('does NOT nudge the agent to re-wrap a notice it never wrote', async () => {
    // THE burned-turn bug. The nudge cannot help: the agent did not author the
    // text, cannot re-wrap it, and is rate-limited — so the "retry" spends a
    // second turn against the same limit and reproduces the same notice.
    seedChannelDest('casa', 'telegram', 'chat-1');
    const { query, pushes } = fakeQuery(limitTurn());

    await processQuery(query, routing, [], 'mock');

    expect(pushes).toHaveLength(0);
  });

  it('REGRESSION: still nudges a normal unwrapped-text turn', async () => {
    // The guard this fix must not break: real agent scratchpad with no
    // <message to=> wrapper still gets the nudge.
    seedChannelDest('casa', 'telegram', 'chat-1');
    const { query, pushes } = fakeQuery([
      { type: 'init', continuation: 'c1' },
      { type: 'result', text: 'я просто думаю вслух' },
    ]);

    await processQuery(query, routing, [], 'mock');

    expect(pushes.join('\n')).toContain('not wrapped');
  });

  it('re-arms the nudge on a later turn — suppression is turn-scoped', async () => {
    // Inverse-mutation guard: a query-scoped flag would pass every test above
    // while silently disabling the no-wrap nudge for the rest of the query.
    seedChannelDest('casa', 'telegram', 'chat-1');
    const { query, pushes } = fakeQuery([
      { type: 'init', continuation: 'c1' },
      { type: 'harness_error', code: 'rate_limit', text: LIMIT_TEXT },
      { type: 'result', text: LIMIT_TEXT },
      // A later turn, agent back on its feet, genuinely unwrapped output.
      { type: 'result', text: 'опять забыл обернуть' },
    ]);

    await processQuery(query, routing, [], 'mock');

    expect(pushes.join('\n')).toContain('not wrapped');
  });

  it('addresses the notice by session routing when the batch has none', async () => {
    // The cron case: the task row carries no channel/platform, so `routing` is
    // all-null and the existing writes here would produce an unaddressed row.
    seedSessionRouting('telegram', 'chat-99', 'thread-7');
    seedChannelDest('casa', 'whatsapp', 'group-1@g.us');
    const { query } = fakeQuery(limitTurn());

    await processQuery(query, routing, [], 'mock');

    const row = getUndeliveredMessages()[0];
    expect(row.channel_type).toBe('telegram');
    expect(row.platform_id).toBe('chat-99');
    expect(row.thread_id).toBe('thread-7');
  });

  it('falls back to the sole destination for a headless session', async () => {
    seedChannelDest('casa', 'whatsapp', 'group-1@g.us');
    const { query } = fakeQuery(limitTurn());

    await processQuery(query, routing, [], 'mock');

    const row = getUndeliveredMessages()[0];
    expect(row.channel_type).toBe('whatsapp');
    expect(row.platform_id).toBe('group-1@g.us');
  });

  it('drops the notice without throwing when nothing resolves', async () => {
    // No destinations, no session routing. Must not kill the turn: the batch
    // still needs its markCompleted, and an exception here would strand it.
    const { query } = fakeQuery(limitTurn());

    await expect(processQuery(query, routing, [], 'mock')).resolves.toBeDefined();
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('does not nudge even when the notice could not be delivered', async () => {
    // Suppression must not depend on delivery succeeding — an undeliverable
    // notice is still not the agent's text to re-wrap.
    const { query, pushes } = fakeQuery(limitTurn());

    await processQuery(query, routing, [], 'mock');

    expect(pushes).toHaveLength(0);
  });
});

describe('a2a hop anchor (in_reply_to on agent destinations)', () => {
  function seedAgentDest(name: string, agentGroupId: string): void {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES (?, ?, 'agent', NULL, NULL, ?)`,
      )
      .run(name, name, agentGroupId);
  }

  function seedChannelDest(name: string, channelType: string, platformId: string): void {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES (?, ?, 'channel', ?, ?, NULL)`,
      )
      .run(name, name, channelType, platformId);
  }

  /** An inbound row the host wrote earlier — the peer's newest, or a channel's. */
  function seedInbound(id: string, seq: number, channelType: string, platformId: string, threadId: string | null): void {
    getInboundDb()
      .prepare(
        `INSERT INTO messages_in (id, seq, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content)
         VALUES (?, ?, 'chat', datetime('now'), 'completed', 1, ?, ?, ?, ?)`,
      )
      .run(id, seq, platformId, channelType, threadId, JSON.stringify({ text: 'earlier' }));
  }

  function lastOut(): { in_reply_to: string | null; thread_id: string | null } {
    const rows = getOutboundDb()
      .prepare('SELECT in_reply_to, thread_id FROM messages_out ORDER BY seq')
      .all() as Array<{ in_reply_to: string | null; thread_id: string | null }>;
    return rows[rows.length - 1];
  }

  beforeEach(() => {
    seedAgentDest('payne', 'payne');
    seedChannelDest('family', 'telegram', 'tg-1');
  });

  // The wedge: a cron turn anchored on the peer's month-old row, whose
  // a2a_hops the host reads as the chain's depth. Depth only ratcheted up
  // until every reply blew MAX_A2A_HOPS and the pair went one-way.
  it('anchors a fresh (task-woken) chain on the batch, not the peer last inbound', () => {
    seedInbound('a2a-stale', 50, 'agent', 'payne', null);
    const routing: RoutingContext = { platformId: null, channelType: null, threadId: null, inReplyTo: 'task-1' };

    dispatchResultText('<message to="payne">сигнал</message>', routing, new Set());

    expect(lastOut().in_reply_to).toBe('task-1');
  });

  it('anchors a reply on the a2a row that woke this turn', () => {
    seedInbound('a2a-stale', 99, 'agent', 'payne', null); // newer by seq, wrong chain
    const routing: RoutingContext = { platformId: null, channelType: null, threadId: null, inReplyTo: 'a2a-live' };

    dispatchResultText('<message to="payne">ответ</message>', routing, new Set());

    expect(lastOut().in_reply_to).toBe('a2a-live');
  });

  it('keeps the per-destination anchor for channel destinations', () => {
    // Channels carry no hop count; the per-destination row is what supplies
    // the thread, so that lookup must stay in place for them.
    seedInbound('ch-1', 7, 'telegram', 'tg-1', 'thread-9');
    const routing: RoutingContext = { platformId: null, channelType: null, threadId: null, inReplyTo: 'task-1' };

    dispatchResultText('<message to="family">Ужин в 8</message>', routing, new Set());

    expect(lastOut().in_reply_to).toBe('ch-1');
    expect(lastOut().thread_id).toBe('thread-9');
  });
});

/**
 * The predicate runs over the turn's RESULT TEXT, not only over thrown errors —
 * so a number in the agent's own prose must never be read as a status code.
 * Incident 2026-08-24: Scrooge answered "Доход: **7 500 GBP/мес**", `\b50[0-9]\b`
 * matched the "500" inside "7 500", the whole turn was discarded as a transient
 * upstream failure, and the reply never reached the user.
 */
describe('isTransientApiError', () => {
  it('does not read money in an answer as a 5xx/429', () => {
    expect(isTransientApiError('Доход: **7 500 GBP/мес** (~$10 000)')).toBe(false);
    expect(isTransientApiError('Остаток 502 GEL на счету')).toBe(false);
    expect(isTransientApiError('Отложено 429 USD')).toBe(false);
    expect(isTransientApiError('Порог 500 000 GEL не достигнут')).toBe(false);
  });

  it('still catches the upstream failures it exists for', () => {
    expect(isTransientApiError('API Error: 500 {"type":"api_error"}')).toBe(true);
    expect(isTransientApiError('Error: 529 {"type":"overloaded_error"}')).toBe(true);
    expect(isTransientApiError('Request failed with status code 503')).toBe(true);
    expect(isTransientApiError('429 Too Many Requests')).toBe(true);
    expect(isTransientApiError('rate_limit_error')).toBe(true);
    expect(isTransientApiError('Overloaded')).toBe(true);
  });
});

describe('processQuery — a real answer is never mistaken for an upstream failure', () => {
  const routing: RoutingContext = { platformId: 'tg-1', channelType: 'telegram', threadId: null, inReplyTo: null };

  function seedDest(): void {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES ('family', 'family', 'channel', 'telegram', 'tg-1', NULL)`,
      )
      .run();
  }

  function fakeQuery(events: ProviderEvent[]): AgentQuery {
    return {
      push: () => {},
      end: () => {},
      abort: () => {},
      events: {
        async *[Symbol.asyncIterator]() {
          for (const e of events) yield e;
        },
      },
    };
  }

  const outRows = () =>
    getOutboundDb().prepare('SELECT content FROM messages_out ORDER BY seq').all() as Array<{ content: string }>;

  function ackStatus(id: string): string | undefined {
    return (
      getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as
        | { status: string }
        | undefined
    )?.status;
  }

  it('delivers a gated answer whose figures look like status codes', async () => {
    // Gate ON is the incident's configuration: blocks are held back for the
    // gate verdict, so `getUserFacingDispatchCount()` is 0 at the result event
    // and cannot act as the guard it was written to be.
    const { markProcessing } = await import('./db/messages-in.js');
    const { extractDataNumbers } = await import('./verification/numbers.js');
    seedDest();
    markProcessing(['m1']);
    const answer = '<message to="family">Доход: 7 500 GBP/мес, аренда 502 GEL</message>';
    const query = fakeQuery([
      { type: 'init', continuation: 'c1' },
      { type: 'assistant_text', text: answer },
      { type: 'result', text: answer },
    ]);

    const result = await processQuery(query, routing, ['m1'], 'mock', true, extractDataNumbers(answer), 1, []);

    expect(result.transientError).toBeFalsy();
    expect(outRows()).toHaveLength(1);
    expect(ackStatus('m1')).toBe('completed');
  });

  it('still retries when the provider flags the result as an error', async () => {
    const { markProcessing } = await import('./db/messages-in.js');
    seedDest();
    markProcessing(['m1']);
    const query = fakeQuery([
      { type: 'init', continuation: 'c1' },
      { type: 'result', text: 'API Error: 503 Service Unavailable', isError: true },
    ]);

    const result = await processQuery(query, routing, ['m1'], 'mock');

    expect(result.transientError).toBe(true);
    expect(ackStatus('m1')).toBe('processing');
  });
});

/**
 * A message that arrives mid-turn is pushed into the running query. Acking it
 * at PUSH time (the old behaviour) declares it answered before the answer
 * exists: if the turn then dies, the host sees nothing pending, never re-wakes,
 * and the user gets silence. The follow-up must ride the turn's own ack.
 */
describe('follow-ups are acked with the turn, not on push', () => {
  const routing: RoutingContext = { platformId: 'tg-1', channelType: 'telegram', threadId: null, inReplyTo: null };

  function seedDest(): void {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES ('family', 'family', 'channel', 'telegram', 'tg-1', NULL)`,
      )
      .run();
  }

  function ackStatus(id: string): string | undefined {
    return (
      getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as
        | { status: string }
        | undefined
    )?.status;
  }

  // Holds the stream open long enough for the 500ms follow-up poll to fire.
  function slowQuery(head: ProviderEvent, tail: ProviderEvent[]): AgentQuery {
    return {
      push: () => {},
      end: () => {},
      abort: () => {},
      events: {
        async *[Symbol.asyncIterator]() {
          yield head;
          await new Promise((r) => setTimeout(r, 1200));
          for (const e of tail) yield e;
        },
      },
    };
  }

  it('leaves a mid-turn follow-up un-acked when the turn dies before answering it', async () => {
    const { markProcessing } = await import('./db/messages-in.js');
    seedDest();
    markProcessing(['m1']);
    insertMessage('f1', 'chat', { text: 'а доход мой ты знаешь' });

    const query = slowQuery({ type: 'init', continuation: 'c1' }, [
      { type: 'result', text: 'API Error: 529 overloaded' },
    ]);

    const result = await processQuery(query, routing, ['m1'], 'mock');

    expect(result.transientError).toBe(true);
    expect(ackStatus('m1')).toBe('processing');
    expect(ackStatus('f1')).toBe('processing');
  });

  it('completes a mid-turn follow-up once the turn delivers', async () => {
    const { markProcessing } = await import('./db/messages-in.js');
    seedDest();
    markProcessing(['m1']);
    insertMessage('f1', 'chat', { text: 'ещё вопрос' });

    const answer = '<message to="family">Отвечаю на оба</message>';
    const query = slowQuery({ type: 'init', continuation: 'c1' }, [
      { type: 'assistant_text', text: answer },
      { type: 'result', text: answer },
    ]);

    const result = await processQuery(query, routing, ['m1'], 'mock');

    expect(result.transientError).toBeFalsy();
    expect(ackStatus('m1')).toBe('completed');
    expect(ackStatus('f1')).toBe('completed');
  });

  it('gives a follow-up turn its own factuality bounces', async () => {
    // Scrooge, 2026-10-02: one long query spent both bounces on its first turn,
    // and every later answer went straight out with the "could not verify"
    // footer instead of being bounced — seven in a row.
    const { markProcessing } = await import('./db/messages-in.js');
    seedDest();
    markProcessing(['m1']);

    const first = '<message to="family">Итого 4088500 ₽</message>';
    const second = '<message to="family">Остаток 7311200 ₽</message>';
    const grounded = '<message to="family">Проверил по выписке — сходится</message>';
    const query: AgentQuery = {
      push: () => {},
      end: () => {},
      abort: () => {},
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: 'init', continuation: 'c1' } as ProviderEvent;
          yield { type: 'result', text: first } as ProviderEvent; // bounce 1
          yield { type: 'result', text: first } as ProviderEvent; // bounce 2
          yield { type: 'result', text: first } as ProviderEvent; // spent → delivered with the footer
          // The person writes again once that answer is out.
          insertMessage('f1', 'chat', { text: 'а остаток?' });
          await new Promise((r) => setTimeout(r, 1200));
          yield { type: 'result', text: second } as ProviderEvent; // must bounce, not ship with the footer
          yield { type: 'result', text: grounded } as ProviderEvent;
        },
      },
    };

    await processQuery(query, routing, ['m1'], 'mock', true, new Set(), 1, []);

    const rows = getOutboundDb().prepare('SELECT content FROM messages_out ORDER BY seq').all() as {
      content: string;
    }[];
    const texts = rows.map((r) => JSON.parse(r.content).text as string);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain('4088500');
    expect(texts[0]).toContain('⚠️');
    expect(texts[1]).toBe('Проверил по выписке — сходится');
  });
});

/**
 * Auto-compaction is a silent window. The SDK runs its summarization request
 * with no stream events and no tool in flight, so the idle watchdog read a
 * perfectly healthy compaction as a wedged stream and killed the turn
 * (scrooge, 2026-10-01: "Archived conversation to …" followed by 240s of
 * silence and "aborting turn" — a whole parser-writing turn lost, the user
 * got "[stream stalled]"). The provider now reports that window via isBusy()
 * and the watchdog waits it out, exactly as it already does for a tool in
 * flight. The host's absolute ceiling stays the backstop.
 */
describe('idle watchdog waits out a provider-reported busy window', () => {
  const routing: RoutingContext = { platformId: 'tg-1', channelType: 'telegram', threadId: null, inReplyTo: null };
  const ANSWER = '<message to="family">Парсер Permata готов</message>';

  beforeEach(() => {
    process.env.NANOCLAW_STREAM_IDLE_TIMEOUT_MS = '150';
  });

  afterEach(() => {
    delete process.env.NANOCLAW_STREAM_IDLE_TIMEOUT_MS;
  });

  function seedDest(): void {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES ('family', 'family', 'channel', 'telegram', 'tg-1', NULL)`,
      )
      .run();
  }

  const outText = () =>
    (getOutboundDb().prepare('SELECT content FROM messages_out ORDER BY seq').all() as Array<{ content: string }>)
      .map((r) => r.content)
      .join('\n');

  /**
   * Goes quiet for `gapMs` — far past the idle ceiling — before answering.
   * `busy` models the provider flag: raised for the silent window, lowered
   * by the event that ends it, same as the SDK message after compaction.
   */
  function compactingQuery(gapMs: number, reportBusy: boolean): AgentQuery {
    let busy = false;
    return {
      push: () => {},
      end: () => {},
      abort: () => {},
      isBusy: () => reportBusy && busy,
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: 'init', continuation: 'c1' } as ProviderEvent;
          busy = true;
          await new Promise((r) => setTimeout(r, gapMs));
          busy = false;
          yield { type: 'result', text: ANSWER } as ProviderEvent;
        },
      },
    };
  }

  it('still treats a silent stream as a stall when the provider reports nothing in flight', async () => {
    const { markProcessing } = await import('./db/messages-in.js');
    seedDest();
    markProcessing(['m1']);

    const result = await processQuery(compactingQuery(500, false), routing, ['m1'], 'mock');

    expect(result.streamStalled).toBe(true);
  });

  it('waits out the busy window and delivers the answer that follows it', async () => {
    const { markProcessing } = await import('./db/messages-in.js');
    seedDest();
    markProcessing(['m1']);

    await processQuery(compactingQuery(500, true), routing, ['m1'], 'mock');

    const out = outText();
    expect(out).not.toContain('stream stalled');
    expect(out).toContain('Парсер Permata готов');
  });
});

/**
 * The iOS "plan for today" button (workout_start_request) is answered by the
 * runner itself: scripts/build-plan.js + Greg's signal file → the plan card.
 * It used to wake the model, which ran the same script and re-typed its JSON
 * (2026-10-02: ~45 s on a healthy run, 5.5 min when the stream stalled).
 * Anything the script can't settle — red day, closed mesocycle, broken
 * builder — still goes to the model, untouched.
 */
describe('serveWorkoutStartRequests — the plan button never wakes the model', () => {
  let agentDir: string;
  const BUILDER = `
const args = process.argv.slice(2);
console.log(JSON.stringify({ day_name: 'Ноги А', week: 3, week_label: 'тяжёлая',
  exercises: [{ slug: 'zhim-nogami', name_ru: 'Жим ногами', target_sets: 4 }], _args: args }));
`;
  beforeEach(() => {
    agentDir = realpathSync(mkdtempSync(join(tmpdir(), 'payne-')));
    mkdirSync(join(agentDir, 'scripts'));
    writeFileSync(join(agentDir, 'scripts', 'build-plan.js'), BUILDER);
  });
  afterEach(() => {
    rmSync(agentDir, { recursive: true, force: true });
  });

  const paths = () => ({
    agentDir,
    healthSignalPath: join(agentDir, 'signal.json'),
    exercisesDir: join(agentDir, 'exercises'),
  });
  const startRequest = (id: string, date = '2026-10-02') =>
    insertMessage(id, 'system', { subtype: 'workout_event', event: 'workout_start_request', payload: { date } });
  const signal = (s: object) => writeFileSync(join(agentDir, 'signal.json'), JSON.stringify(s));

  it('answers with the plan card and consumes the request', () => {
    startRequest('ws1');
    const survivors = serveWorkoutStartRequests(getPendingMessages(), paths());
    expect(survivors).toHaveLength(0);
    const out = getUndeliveredMessages();
    expect(out).toHaveLength(1);
    const c = JSON.parse(out[0].content);
    expect(c.type).toBe('workout_plan');
    expect(c.payload.workout_id).toBe('2026-10-02');
    expect(c.payload.plan_json.day_name).toBe('Ноги А');
    expect(getPendingMessages()).toHaveLength(0);
  });

  it("applies Greg's yellow signal for that date", () => {
    signal({ date: '2026-10-02', level: 'yellow', readiness: 55 });
    startRequest('ws1');
    serveWorkoutStartRequests(getPendingMessages(), paths());
    const plan = JSON.parse(getUndeliveredMessages()[0].content).payload.plan_json;
    expect(plan._args).toEqual(['--workout-id', '2026-10-02', '--health', 'yellow']);
  });

  it('a red day goes to the model untouched — no card', () => {
    signal({ date: '2026-10-02', level: 'red', readiness: 38 });
    startRequest('ws1');
    const survivors = serveWorkoutStartRequests(getPendingMessages(), paths());
    expect(survivors.map((m) => m.id)).toEqual(['ws1']);
    expect(getUndeliveredMessages()).toHaveLength(0);
    expect(getPendingMessages()).toHaveLength(1);
  });

  it('a closed mesocycle goes to the model', () => {
    writeFileSync(join(agentDir, 'scripts', 'build-plan.js'), `console.log(JSON.stringify({ cycle_complete: true }))`);
    startRequest('ws1');
    expect(serveWorkoutStartRequests(getPendingMessages(), paths()).map((m) => m.id)).toEqual(['ws1']);
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('a failing builder goes to the model', () => {
    writeFileSync(join(agentDir, 'scripts', 'build-plan.js'), `process.exit(2)`);
    startRequest('ws1');
    expect(serveWorkoutStartRequests(getPendingMessages(), paths()).map((m) => m.id)).toEqual(['ws1']);
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('an agent without the builder gets the request as before', () => {
    rmSync(join(agentDir, 'scripts'), { recursive: true, force: true });
    startRequest('ws1');
    expect(serveWorkoutStartRequests(getPendingMessages(), paths()).map((m) => m.id)).toEqual(['ws1']);
  });

  it('a request without a valid date goes to the model', () => {
    startRequest('ws1', 'today');
    expect(serveWorkoutStartRequests(getPendingMessages(), paths()).map((m) => m.id)).toEqual(['ws1']);
    expect(getUndeliveredMessages()).toHaveLength(0);
  });

  it('leaves chat and other workout events alone', () => {
    insertMessage('c1', 'chat', { sender: 'Sergei', text: 'Давай план на сегодня' });
    insertMessage('s1', 'system', { subtype: 'workout_event', event: 'set_log', payload: { workout_id: '2026-10-02' } });
    const survivors = serveWorkoutStartRequests(getPendingMessages(), paths());
    expect(survivors.map((m) => m.id).sort()).toEqual(['c1', 's1']);
    expect(getUndeliveredMessages()).toHaveLength(0);
  });
});

/**
 * A stream that stalls after a tool call (Payne, 2026-10-02). The SDK handed
 * over a tool_use block and then nothing: the API message never completed and
 * the tool never ran. The watchdog took the streamed block for a running tool
 * and waited with no end; only the user's follow-up got the host to kill the
 * container, 3.5 minutes in. Had the watchdog fired, it would have acked the
 * batch and the request was gone.
 *
 * Now a tool counts as running only while the provider says it executes it
 * (hooks around the real run). A block the provider never ran times out fast.
 * A stall that delivered nothing hands the batch back for a fresh container;
 * one that already delivered something completes, so nothing is sent twice.
 */
describe('a stream that stalls after a tool call', () => {
  const routing: RoutingContext = { platformId: 'tg-1', channelType: 'telegram', threadId: null, inReplyTo: null };
  const init = { type: 'init', continuation: 'c1' } as ProviderEvent;
  const toolStart = { type: 'tool_use_start', id: 't1' } as ProviderEvent;

  beforeEach(() => {
    process.env.NANOCLAW_STREAM_IDLE_TIMEOUT_MS = '10000';
    process.env.NANOCLAW_TOOL_DISPATCH_TIMEOUT_MS = '100';
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES ('family', 'family', 'channel', 'telegram', 'tg-1', NULL)`,
      )
      .run();
  });

  afterEach(() => {
    delete process.env.NANOCLAW_STREAM_IDLE_TIMEOUT_MS;
    delete process.env.NANOCLAW_TOOL_DISPATCH_TIMEOUT_MS;
  });

  const outText = () =>
    (getOutboundDb().prepare('SELECT content FROM messages_out ORDER BY seq').all() as Array<{ content: string }>)
      .map((r) => r.content)
      .join('\n');
  const ackStatus = (id: string) =>
    (getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as { status: string } | undefined)
      ?.status;

  /** Yields `before`, goes quiet for `quietMs`, then yields `after`. */
  function stallingQuery(opts: {
    before: ProviderEvent[];
    quietMs: number;
    after?: ProviderEvent[];
    executing?: () => boolean;
  }): AgentQuery {
    return {
      push: () => {},
      end: () => {},
      abort: () => {},
      ...(opts.executing ? { toolsExecuting: opts.executing } : {}),
      events: {
        async *[Symbol.asyncIterator]() {
          for (const e of opts.before) yield e;
          await new Promise((r) => setTimeout(r, opts.quietMs));
          for (const e of opts.after ?? []) yield e;
        },
      },
    };
  }

  it('a tool call the provider never ran is a stall — the batch goes back for a retry, quietly', async () => {
    insertMessage('m1', 'chat', { sender: 'Sergei', text: 'Давай план на сегодня' });
    markProcessing(['m1']);
    const t0 = Date.now();

    const result = await processQuery(
      stallingQuery({ before: [init, toolStart], quietMs: 5000, executing: () => false }),
      routing,
      ['m1'],
      'mock',
    );

    expect(Date.now() - t0).toBeLessThan(3000); // the dispatch timeout + a bounded drain, not the idle ceiling
    expect(result.streamStalled).toBe(true);
    expect(ackStatus('m1')).toBe('processing');
    expect(outText()).not.toContain('stream stalled');
  });

  it('a tool the provider is running is waited out, however quiet', async () => {
    process.env.NANOCLAW_STREAM_IDLE_TIMEOUT_MS = '150';
    markProcessing(['m1']);

    const result = await processQuery(
      stallingQuery({
        before: [init, toolStart],
        quietMs: 500,
        after: [
          { type: 'tool_use_end', id: 't1' } as ProviderEvent,
          { type: 'result', text: '<message to="family">План готов</message>' } as ProviderEvent,
        ],
        executing: () => true,
      }),
      routing,
      ['m1'],
      'mock',
    );

    expect(result.streamStalled).toBeFalsy();
    expect(outText()).toContain('План готов');
  });

  it('a provider without the execution signal keeps the old tolerance for a started tool', async () => {
    process.env.NANOCLAW_STREAM_IDLE_TIMEOUT_MS = '150';
    markProcessing(['m1']);

    const result = await processQuery(
      stallingQuery({
        before: [init, toolStart],
        quietMs: 500,
        after: [
          { type: 'tool_use_end', id: 't1' } as ProviderEvent,
          { type: 'result', text: '<message to="family">План готов</message>' } as ProviderEvent,
        ],
      }),
      routing,
      ['m1'],
      'mock',
    );

    expect(result.streamStalled).toBeFalsy();
    expect(outText()).toContain('План готов');
  });

  it('once something reached the user, a stall completes the batch — a retry would send it twice', async () => {
    // Still a stall (the container exits, taking the wedged SDK process along),
    // but the batch is acked: re-running the turn would repeat the message.
    insertMessage('m1', 'chat', { sender: 'Sergei', text: 'Давай план на сегодня' });
    markProcessing(['m1']);

    const result = await processQuery(
      stallingQuery({
        before: [init, { type: 'assistant_text', text: '<message to="family">Щас соберу</message>' } as ProviderEvent, toolStart],
        quietMs: 5000,
        executing: () => false,
      }),
      routing,
      ['m1'],
      'mock',
    );

    expect(result.streamStalled).toBe(true);
    expect(ackStatus('m1')).toBe('completed');
    expect(outText()).toContain('Щас соберу');
    expect(outText()).not.toContain('stream stalled');
  });

  it('a batch that already stalled twice tells the user instead of a third silent retry', async () => {
    insertMessage('m1', 'chat', { sender: 'Sergei', text: 'Давай план на сегодня' });
    getInboundDb().prepare('UPDATE messages_in SET tries = 2 WHERE id = ?').run('m1');
    markProcessing(['m1']);

    const result = await processQuery(
      stallingQuery({ before: [init, toolStart], quietMs: 5000, executing: () => false }),
      routing,
      ['m1'],
      'mock',
    );

    expect(result.streamStalled).toBe(true);
    expect(ackStatus('m1')).toBe('completed');
    expect(outText()).toContain('stream stalled');
  });
});

/**
 * 2026-10-13: mid-workout Payne answered swaps and sets in the chat — hidden
 * behind the workout screen, so his swap notes and a «Тянет?» were read only
 * after the workout. Two causes: a reply to a workout event went wherever its
 * <message> was addressed (the chat), and an on-plan set (trigger=0) arriving
 * while the query was still open got a model turn of its own.
 */
describe('mid-workout replies', () => {
  const routing: RoutingContext = { platformId: null, channelType: null, threadId: null, inReplyTo: null };
  const base = {
    seq: 1,
    timestamp: '2026-10-13T02:24:38Z',
    status: 'pending',
    process_after: null,
    recurrence: null,
    tries: 0,
    trigger: 1,
    platform_id: null,
    channel_type: null,
    thread_id: null,
    source_session_id: null,
  };
  const event = (id: string, name: string, payload: object): MessageInRow =>
    ({ ...base, id, kind: 'system', content: JSON.stringify({ subtype: 'workout_event', event: name, payload, tag: 'workout' }) }) as MessageInRow;
  const setLog = (id: string, workoutId = '2026-10-13') =>
    event(id, 'set_log', { workout_id: workoutId, exercise_slug: 'obratnaya-babochka', set_idx: 0, reps: 15, weight: 35 });

  function seedPhone(): void {
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES ('sergei-iphone', 'sergei-iphone', 'channel', 'ios-app-v2', 'ios-app-v2:default', NULL)`,
      )
      .run();
  }

  function outRows(): Array<{ kind: string; content: string }> {
    return getOutboundDb().prepare('SELECT kind, content FROM messages_out ORDER BY seq').all() as Array<{
      kind: string;
      content: string;
    }>;
  }

  function ackStatus(id: string): string | undefined {
    return (
      getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as
        | { status: string }
        | undefined
    )?.status;
  }

  function insertEvent(id: string, name: string, payload: object, trigger: 0 | 1): void {
    insertMessage(id, 'system', { subtype: 'workout_event', event: name, payload, tag: 'workout' }, { trigger });
  }

  // Holds the stream open past the 500ms follow-up poll, recording pushes.
  function openQuery(pushes: string[], tail: ProviderEvent[] = [], holdMs = 1200): AgentQuery {
    return {
      push: (m: string) => pushes.push(m),
      end: () => {},
      abort: () => {},
      events: {
        async *[Symbol.asyncIterator]() {
          yield { type: 'init', continuation: 'c1' } as ProviderEvent;
          await new Promise((r) => setTimeout(r, holdMs));
          for (const e of tail) yield e;
        },
      },
    };
  }

  afterEach(() => setCurrentLiveWorkout(null));

  describe('liveWorkoutIdOf', () => {
    it('names the workout when the turn answers only sets and swaps', () => {
      const rows = [
        setLog('a'),
        event('b', 'exercise_swap_request', { workout_id: '2026-10-13', exercise_slug: 'zhim-ganteley-lezha' }),
        event('c', 'exercise_swap_confirm', { workout_id: '2026-10-13', original_slug: 'x', new_slug: 'y' }),
        event('d', 'exercise_done', { workout_id: '2026-10-13', exercise_slug: 'x' }),
      ];
      expect(liveWorkoutIdOf(rows)).toBe('2026-10-13');
    });

    it('is null once the workout screen has closed', () => {
      expect(liveWorkoutIdOf([setLog('a'), event('b', 'workout_complete', { workout_id: '2026-10-13' })])).toBeNull();
      expect(liveWorkoutIdOf([event('b', 'workout_abort', { workout_id: '2026-10-13' })])).toBeNull();
    });

    it('is null for events sent from the chat (plan button, empty thread)', () => {
      expect(liveWorkoutIdOf([event('a', 'workout_start_request', { date: '2026-10-13' })])).toBeNull();
      expect(liveWorkoutIdOf([event('a', 'intro_request', {})])).toBeNull();
    });

    it('is null when the user also wrote in the chat', () => {
      const chat = { ...base, id: 'c', kind: 'chat', content: JSON.stringify({ text: 'локоть ок' }) } as MessageInRow;
      expect(liveWorkoutIdOf([setLog('a'), chat])).toBeNull();
    });

    it('is null for no rows or for two different workouts', () => {
      expect(liveWorkoutIdOf([])).toBeNull();
      expect(liveWorkoutIdOf([setLog('a', '2026-10-12'), setLog('b', '2026-10-13')])).toBeNull();
    });
  });

  it('puts a message to the phone on the workout screen while a workout is live', () => {
    seedPhone();
    setCurrentLiveWorkout('2026-10-13');
    dispatchResultText('<message to="sergei-iphone">Локоть тянет — сбрось вес.</message>', routing, new Set());
    const rows = outRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('control');
    expect(JSON.parse(rows[0].content)).toEqual({
      type: 'coach_message',
      payload: { workout_id: '2026-10-13', text: 'Локоть тянет — сбрось вес.' },
    });
  });

  it('counts the coach line as delivered, so the turn is not retried as silent', () => {
    seedPhone();
    setCurrentLiveWorkout('2026-10-13');
    resetUserFacingDispatch();
    dispatchResultText('<message to="sergei-iphone">Сбрось вес.</message>', routing, new Set());
    expect(getUserFacingDispatchCount()).toBe(1);
  });

  it('keeps the chat when no workout is live', () => {
    seedPhone();
    dispatchResultText('<message to="sergei-iphone">Готово · Верх Б</message>', routing, new Set());
    const rows = outRows();
    expect(rows[0].kind).toBe('chat');
    expect(JSON.parse(rows[0].content)).toEqual({ text: 'Готово · Верх Б' });
  });

  it('does not push an on-plan set into an open query', async () => {
    markProcessing(['m1']);
    insertEvent('s1', 'set_log', { workout_id: '2026-10-13', exercise_slug: 'obratnaya-babochka', set_idx: 0 }, 0);
    const pushes: string[] = [];

    await processQuery(openQuery(pushes, [{ type: 'result', text: '<internal>молчу</internal>' }]), routing, ['m1'], 'mock');

    expect(pushes).toHaveLength(0);
    expect(ackStatus('s1')).toBeUndefined();
  });

  it('an on-plan set rides along with the next waking event', async () => {
    markProcessing(['m1']);
    insertEvent('s1', 'set_log', { workout_id: '2026-10-13', exercise_slug: 'x', set_idx: 0 }, 0);
    insertEvent('s2', 'set_log', { workout_id: '2026-10-13', exercise_slug: 'x', set_idx: 1, deviations: [{ kind: 'failure' }] }, 1);
    const pushes: string[] = [];

    await processQuery(openQuery(pushes, [{ type: 'result', text: '<internal>ок</internal>' }]), routing, ['m1'], 'mock');

    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toContain('"set_idx":0');
    expect(pushes[0]).toContain('"set_idx":1');
  });

  it('a follow-up workout event moves the reply to the workout screen', async () => {
    seedPhone();
    markProcessing(['m1']);
    insertEvent('s1', 'exercise_swap_request', { workout_id: '2026-10-13', exercise_slug: 'zhim-ganteley-lezha' }, 1);
    const reply = '<message to="sergei-iphone">Первым стоит хамер.</message>';

    await processQuery(
      openQuery([], [{ type: 'assistant_text', text: reply }, { type: 'result', text: reply }]),
      routing,
      ['m1'],
      'mock',
    );

    const rows = outRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('control');
    expect(JSON.parse(rows[0].content).payload).toEqual({ workout_id: '2026-10-13', text: 'Первым стоит хамер.' });
  });

  it('a follow-up chat message moves the reply back to the chat', async () => {
    seedPhone();
    setCurrentLiveWorkout('2026-10-13');
    markProcessing(['m1']);
    insertMessage('c1', 'chat', { text: 'Ну всё ещё побаливает' });
    const reply = '<message to="sergei-iphone">Больно в пояснице или в локте?</message>';

    await processQuery(
      openQuery([], [{ type: 'assistant_text', text: reply }, { type: 'result', text: reply }]),
      routing,
      ['m1'],
      'mock',
    );

    expect(outRows()[0].kind).toBe('chat');
  });
});

/**
 * Subagents run in the background by default: the parent's turn ends while
 * they work, and the CLI streams nothing while one of their tools runs. Ending
 * the query then kills the subagent, with the batch acked and no word to the
 * user.
 */
describe("a background subagent's tool after the parent's result", () => {
  const routing: RoutingContext = { platformId: 'tg-1', channelType: 'telegram', threadId: null, inReplyTo: null };
  const IDLE_MS = 150;

  beforeEach(() => {
    process.env.NANOCLAW_STREAM_IDLE_TIMEOUT_MS = String(IDLE_MS);
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES ('family', 'family', 'channel', 'telegram', 'tg-1', NULL)`,
      )
      .run();
  });
  afterEach(() => {
    delete process.env.NANOCLAW_STREAM_IDLE_TIMEOUT_MS;
  });

  const quiet = () => new Promise((r) => setTimeout(r, IDLE_MS * 4));
  const task = (subtype: string) => ({ type: 'system', subtype, task_id: 'sub-1', tool_use_id: 'toolu_agent' });
  const result = (text: string) => ({ type: 'result', subtype: 'success', is_error: false, result: text });
  const innerCall = {
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id: 'inner', name: 'Bash', input: {} }] },
    parent_tool_use_id: 'toolu_agent',
  };

  /** Runs the real translation and tool tracker under the real poll loop. */
  async function run(script: (tools: ReturnType<typeof createToolExecutionTracker>) => AsyncGenerator<unknown>) {
    const tools = createToolExecutionTracker();
    let aborted = false;
    markProcessing(['m1']);
    await processQuery(
      {
        push: () => {},
        end: () => {},
        abort: () => {
          aborted = true;
        },
        toolsExecuting: tools.isRunning,
        events: translateStream(script(tools), {
          tools,
          compaction: createCompactionTracker(),
          isAborted: () => aborted,
        }),
      },
      routing,
      ['m1'],
      'mock',
    );
    const rows = getOutboundDb().prepare('SELECT content FROM messages_out ORDER BY seq').all() as { content: string }[];
    return { aborted, out: rows.map((r) => r.content).join('\n') };
  }

  it('is waited out, and the review reaches the user', async () => {
    const { aborted, out } = await run(async function* (tools) {
      yield task('task_started');
      yield innerCall;
      tools.started('inner', 'sub-1');
      yield result('<message to="family">Смотрю</message>');
      await quiet();
      tools.finished('inner');
      yield task('task_notification');
      yield result('<message to="family">Разбор готов</message>');
    });
    expect(out).toContain('Разбор готов');
    expect(aborted).toBe(false);
  });

  it('whose end got lost holds the query only until the subagent reports back', async () => {
    const { aborted, out } = await run(async function* (tools) {
      yield task('task_started');
      yield innerCall;
      tools.started('inner', 'sub-1');
      yield result('<message to="family">Смотрю</message>');
      yield task('task_notification');
      await quiet();
      yield result('<message to="family">поздно</message>');
    });
    expect(aborted).toBe(true);
    expect(out).not.toContain('поздно');
  });

  it('does not hold the query once the parent has stopped the subagent', async () => {
    // As CLI 2.1.138 sends it: the stopped subagent's tool gets no end and the
    // subagent no task_notification, only task_updated says that it is over.
    const { aborted, out } = await run(async function* (tools) {
      yield task('task_started');
      tools.started('inner', 'sub-1');
      yield {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'stop', name: 'TaskStop', input: { task_id: 'sub-1' } }] },
        parent_tool_use_id: null,
      };
      tools.started('stop');
      tools.finished('stop');
      yield { ...task('task_updated'), patch: { status: 'killed', end_time: 1 } };
      yield {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'stop', content: 'Successfully stopped task: sub-1' }] },
        parent_tool_use_id: null,
      };
      yield result('<message to="family">Остановил</message>');
      await quiet();
      yield result('<message to="family">поздно</message>');
    });
    expect(aborted).toBe(true);
    expect(out).not.toContain('поздно');
  });

  it('a subagent that runs no tool and says nothing still hits the idle limit', async () => {
    const { aborted, out } = await run(async function* () {
      yield task('task_started');
      yield result('<message to="family">Смотрю</message>');
      await quiet();
      yield result('<message to="family">поздно</message>');
    });
    expect(aborted).toBe(true);
    expect(out).not.toContain('поздно');
  });
});

/**
 * A background subagent works on after the parent's `result`. A row completed
 * at that point is due nowhere: if the container dies, the host wakes nobody
 * and the work is gone without a word. So the rows a subagent may be working
 * for stay claimed until the CLI says that it is idle: no subagent at work, no
 * report waiting for its turn.
 *
 * The message orders are the ones the CLI sends (2.1.280 and 2.1.351 alike).
 */
describe('a message stays open while subagents still work for it', () => {
  const routing: RoutingContext = { platformId: 'tg-1', channelType: 'telegram', threadId: null, inReplyTo: null };

  beforeEach(() => {
    process.env.NANOCLAW_STREAM_IDLE_TIMEOUT_MS = '3000';
    getInboundDb()
      .prepare(
        `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
         VALUES ('family', 'family', 'channel', 'telegram', 'tg-1', NULL)`,
      )
      .run();
    insertMessage('m1', 'chat', { sender: 'Owner', text: 'разбери видео' });
    markProcessing(['m1']);
  });
  afterEach(() => {
    delete process.env.NANOCLAW_STREAM_IDLE_TIMEOUT_MS;
  });

  const started = (id: string, extra: object = { task_type: 'local_agent', tool_use_id: `toolu_${id}` }) => ({
    type: 'system',
    subtype: 'task_started',
    task_id: id,
    ...extra,
  });
  const ended = (id: string) => [
    { type: 'system', subtype: 'task_updated', task_id: id, patch: { status: 'completed', end_time: 1 } },
    { type: 'system', subtype: 'task_notification', task_id: id, tool_use_id: `toolu_${id}`, status: 'completed' },
  ];
  const cutOff = (id: string) => ({ type: 'system', subtype: 'task_notification', task_id: id, status: 'stopped' });
  const state = (state: string) => ({ type: 'system', subtype: 'session_state_changed', state });
  const init = { type: 'system', subtype: 'init', session_id: 's1' };
  const requesting = { type: 'system', subtype: 'status', status: 'requesting' };
  const turn = [init, requesting];
  const says = (text: string, extra: object = {}) => ({
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 1,
    result: `<message to="family">${text}</message>`,
    ...extra,
  });
  // The turn of a report. Reports that come in together: all but the last get
  // a turn without a request, and the last one's request carries them all.
  const own = { origin: { kind: 'task-notification' } };
  const emptyTurn = [init, { type: 'result', subtype: 'success', is_error: false, num_turns: 0, result: '', ...own }];
  const idle = state('idle');

  const ack = (id: string) =>
    (
      getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as
        | { status: string }
        | undefined
    )?.status;
  const acks = (...ids: string[]) => ids.map((id) => `${id} ${ack(id)}`).join(', ');
  const outText = () =>
    (getOutboundDb().prepare('SELECT content FROM messages_out ORDER BY seq').all() as { content: string }[])
      .map((r) => r.content)
      .join('\n');

  /** `ask` puts a message of the owner's into the running query, the way the follow-up poll does. */
  function run(script: (ask: (id: string) => Promise<void>) => AsyncGenerator<unknown>, gateOn = false) {
    const tools = createToolExecutionTracker();
    let aborted = false;
    let pushed = () => {};
    const ask = async (id: string) => {
      const arrived = new Promise<void>((r) => (pushed = r));
      insertMessage(id, 'chat', { sender: 'Owner', text: 'вопрос' });
      await arrived;
      await new Promise((r) => setTimeout(r, 0));
    };
    return processQuery(
      {
        push: () => pushed(),
        end: () => {},
        abort: () => {
          aborted = true;
        },
        toolsExecuting: tools.isRunning,
        subagents: tools.subagents,
        events: translateStream(script(ask), {
          tools,
          compaction: createCompactionTracker(),
          isAborted: () => aborted,
        }),
      },
      routing,
      ['m1'],
      'mock',
      gateOn,
      new Set(),
      gateOn ? 1 : 0,
      [],
    );
  }

  type Script = (ask: (id: string) => Promise<void>, see: (...ids: string[]) => void) => AsyncGenerator<unknown>;
  /** name → [script, what `see` finds] */
  const orders: Record<string, [Script, string[]]> = {
    'two reports come in together': [
      async function* (_ask, see) {
        yield* [...turn, started('a1'), started('a2'), requesting, says('Смотрю')];
        see('m1');
        yield* [...ended('a1'), ...ended('a2'), ...emptyTurn];
        see('m1');
        yield* turn;
        see('m1');
        yield* [says('Разбор готов', own), idle];
        see('m1');
      },
      ['m1 processing', 'm1 processing', 'm1 processing', 'm1 completed'],
    ],
    'a report comes in while a question is being answered': [
      async function* (ask, see) {
        yield* [...turn, started('a1'), requesting, says('Смотрю')];
        await ask('m2');
        yield* [...turn, ...ended('a1'), says('Ответ на вопрос')];
        see('m1', 'm2');
        yield* [...turn, says('Разбор готов', own), idle];
        see('m1', 'm2');
      },
      ['m1 processing, m2 completed', 'm1 completed, m2 completed'],
    ],
    'a question was queued before the report': [
      async function* (ask, see) {
        yield* [...turn, started('a1'), requesting];
        await ask('m2');
        yield* [...ended('a1'), says('Смотрю')];
        yield* [...turn, says('Ответ на вопрос')];
        see('m1');
        yield* turn;
        see('m1');
        yield* [says('Разбор готов', own), idle];
        see('m1', 'm2');
      },
      ['m1 processing', 'm1 processing', 'm1 completed, m2 completed'],
    ],
    'a question was queued between two reports': [
      async function* (ask, see) {
        yield* [...turn, started('a1'), started('a2'), requesting, ...ended('a1')];
        await ask('m2');
        yield* [...ended('a2'), says('Смотрю')];
        yield* [...turn, says('Первый разбор', own)];
        see('m1');
        yield* [...turn, says('Ответ на вопрос')];
        see('m1');
        yield* [...turn, says('Второй разбор', own), idle];
        see('m1', 'm2');
      },
      ['m1 processing', 'm1 processing', 'm1 completed, m2 completed'],
    ],
    'the parent takes a report in between two tool calls': [
      async function* (ask, see) {
        yield* [...turn, started('a1'), requesting, says('Смотрю')];
        await ask('m2');
        yield* [...turn, ...ended('a1'), requesting, says('Ответ и разбор'), idle];
        see('m1', 'm2');
      },
      ['m1 completed, m2 completed'],
    ],
    'a second message gets a subagent of its own': [
      async function* (ask, see) {
        yield* [...turn, started('a1'), requesting, says('Смотрю')];
        await ask('m2');
        yield* [...turn, started('a2'), requesting, says('И это смотрю')];
        see('m1', 'm2');
        yield* [...ended('a1'), ...turn, says('Первый разбор', own)];
        see('m1', 'm2');
        yield* [...ended('a2'), ...turn, says('Второй разбор', own), idle];
        see('m1', 'm2');
      },
      ['m1 processing, m2 processing', 'm1 processing, m2 processing', 'm1 completed, m2 completed'],
    ],
    'a restart cut two subagents off': [
      async function* (_ask, see) {
        yield* [cutOff('a1'), cutOff('a2'), state('running'), ...emptyTurn];
        see('m1');
        yield* [...turn, started('a3'), requesting, says('Смотрю ещё раз')];
        see('m1');
        yield* [...ended('a3'), ...turn, says('Разбор готов', own), idle];
        see('m1');
      },
      ['m1 processing', 'm1 processing', 'm1 completed'],
    ],
    'a restart cut one off, and the CLI was idle before it had read the prompt': [
      async function* (_ask, see) {
        yield* [cutOff('a1'), state('running'), ...emptyTurn, idle];
        see('m1');
        yield* [state('running'), ...turn];
        see('m1');
        yield* [says('Разбор готов'), idle];
        see('m1');
      },
      ['m1 processing', 'm1 processing', 'm1 completed'],
    ],
  };

  for (const gateOn of [false, true]) {
    describe(gateOn ? 'with the factuality gate' : 'without the factuality gate', () => {
      for (const [name, [script, expected]] of Object.entries(orders)) {
        it(name, async () => {
          const seen: string[] = [];
          const result = await run((ask) => script(ask, (...ids) => seen.push(acks(...ids))), gateOn);
          expect(seen).toEqual(expected);
          expect(result.streamStalled).toBeFalsy();
        });
      }
    });
  }

  it('a question that is still waiting is not completed by an empty result', async () => {
    let atEmptyResult: string | undefined;
    await run(async function* (ask) {
      yield* [...turn, started('a1'), started('a2'), requesting, says('Смотрю')];
      yield* [...ended('a1'), ...ended('a2')];
      await ask('m2');
      yield* emptyTurn;
      atEmptyResult = ack('m2');
      yield* [...turn, says('Разбор', own), ...turn, says('Ответ'), idle];
    });
    expect(atEmptyResult).toBe('processing');
    expect(ack('m2')).toBe('completed');
  });

  it('a review the gate sent back is not the answer yet', async () => {
    let afterBounce: string | undefined;
    await run(async function* () {
      yield* [...turn, started('a1'), requesting, says('Смотрю'), ...ended('a1')];
      yield* [...turn, says('Глубина 142.37', own), idle];
      afterBounce = ack('m1');
      yield* [...turn, says('Глубину не проверить'), idle];
    }, true);
    expect(afterBounce).toBe('processing');
    expect(ack('m1')).toBe('completed');
  });

  describe('when the query ends before the review', () => {
    const quiet = () => new Promise((r) => setTimeout(r, 600));
    const launch = [...turn, started('a1'), requesting, says('Смотрю')];
    const endings: Record<string, (ask: (id: string) => Promise<void>) => AsyncGenerator<unknown>> = {
      'the idle limit, a subagent never reports': async function* () {
        yield* launch;
        await quiet();
      },
      'the idle limit, the turn with the report stalls': async function* () {
        yield* [...launch, ...ended('a1'), ...turn];
        await quiet();
      },
      'the idle limit, the turn after a bounce stalls': async function* () {
        yield* [...launch, ...ended('a1'), ...turn, { ...says('', own), result: 'разбор без обёртки' }, idle, ...turn];
        await quiet();
      },
      'the stream closes': async function* () {
        yield* launch;
      },
      'the stream closes in the turn with the report': async function* () {
        yield* [...launch, ...ended('a1'), ...turn];
      },
    };

    for (const [name, script] of Object.entries(endings)) {
      it(`${name}: goes back to the host twice, then the user is told`, async () => {
        process.env.NANOCLAW_STREAM_IDLE_TIMEOUT_MS = '150';
        const first = await run(script, true);
        expect(first.streamStalled).toBe(true); // the caller exits without completing
        expect(ack('m1')).toBe('processing');
        expect(outText()).not.toContain('stream stalled');

        getInboundDb().prepare("UPDATE messages_in SET tries = 2 WHERE id = 'm1'").run();
        await run(script, true);
        expect(ack('m1')).toBe('completed');
        expect(outText()).toContain('stream stalled');
      });
    }
  });

  const streams = (text: string) => ({
    type: 'assistant',
    message: { content: [{ type: 'text', text: `<message to="family">${text}</message>` }] },
    parent_tool_use_id: null,
  });

  it('a review that went out before the stream stalled is not asked for again', async () => {
    await run(async function* () {
      yield* [...turn, started('a1'), requesting, says('Смотрю'), ...ended('a1'), ...turn, streams('Разбор готов')];
      process.env.NANOCLAW_STREAM_IDLE_TIMEOUT_MS = '150';
      yield { type: 'system', subtype: 'status', status: null };
      await new Promise((r) => setTimeout(r, 600));
    });
    expect(outText()).toContain('Разбор готов');
    expect(outText()).not.toContain('stream stalled');
    expect(ack('m1')).toBe('completed');
  });

  it('what went out may be the answer to a question instead: then the review is asked for again', async () => {
    const result = await run(async function* (ask) {
      yield* [...turn, started('a1'), requesting];
      await ask('m2');
      yield* [...ended('a1'), says('Смотрю'), ...turn, streams('Ответ на вопрос')];
      process.env.NANOCLAW_STREAM_IDLE_TIMEOUT_MS = '150';
      yield { type: 'system', subtype: 'status', status: null };
      await new Promise((r) => setTimeout(r, 600));
    });
    expect(result.streamStalled).toBe(true);
    expect(ack('m1')).toBe('processing');
  });

  it('an overloaded API in the turn with the report leaves the message to the host', async () => {
    const result = await run(async function* () {
      yield* [...turn, started('a1'), requesting, says('Смотрю'), ...ended('a1'), ...turn];
      yield { type: 'result', subtype: 'success', is_error: true, result: 'API Error: 529 overloaded', ...own };
    });
    expect(result.transientError).toBe(true);
    expect(ack('m1')).toBe('processing');
  });

  it('a CLI that never says it is idle: completed after the silence, not asked for again', async () => {
    let atReview: string | undefined;
    process.env.NANOCLAW_STREAM_IDLE_TIMEOUT_MS = '150';
    const result = await run(async function* () {
      yield* [...turn, started('a1'), requesting, says('Смотрю'), ...ended('a1'), ...turn, says('Разбор готов', own)];
      atReview = ack('m1');
      await new Promise((r) => setTimeout(r, 600));
    });
    expect(atReview).toBe('processing');
    expect(result.streamStalled).toBeFalsy(); // the caller completes the batch
    expect(outText()).not.toContain('stream stalled');
  });

  describe('a query that ends without the idle signal says so in the log', () => {
    const launch = [...turn, started('a1'), requesting, says('Смотрю'), ...ended('a1'), ...turn];
    const review = [...launch, says('Разбор готов', own)];
    const answer = [...turn, says('Ответ')];

    async function logged(...messages: unknown[]): Promise<string[]> {
      const spy = spyOn(console, 'error').mockImplementation(() => {});
      try {
        await run(async function* () {
          yield* messages;
        });
        return spy.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('idle signal'));
      } finally {
        spy.mockRestore();
      }
    }
    const line = (settled: string) => [
      `[poll-loop] Query ended without an idle signal from the CLI — 1 message(s) held for subagents: ${settled}`,
    ];

    it('the last turn answered', async () => {
      expect(await logged(...review)).toEqual(line('completed, the last turn had ended'));
    });

    it('the turn with the report never ended', async () => {
      expect(await logged(...launch)).toEqual(line('left for a fresh container'));
      getInboundDb().prepare("UPDATE messages_in SET tries = 2 WHERE id = 'm1'").run();
      expect(await logged(...launch)).toEqual(line('completed, retries used up or output already delivered'));
    });

    it('an overloaded API in the turn with the report', async () => {
      const overloaded = { type: 'result', subtype: 'success', is_error: true, result: 'API Error: 529 overloaded', ...own };
      expect(await logged(...launch, overloaded)).toEqual(line('left for a fresh container'));
    });

    it('not when the signal came, nor without subagents', async () => {
      expect(await logged(...review, idle)).toEqual([]);
      expect(await logged(...review, idle, ...turn, started('a2'), requesting)).toEqual([]);
      expect(await logged(...answer)).toEqual([]);
    });
  });

  describe('and nothing changes for an agent without subagents', () => {
    const atResult = async (...messages: unknown[]) => {
      let status: string | undefined;
      const result = await run(async function* () {
        yield* messages;
        status = ack('m1');
        yield idle;
      });
      expect(result.streamStalled).toBeFalsy();
      return status;
    };

    it('a command left running in the background holds nothing', async () => {
      const command = started('b1', { task_type: 'local_bash', tool_use_id: 'toolu_b1' });
      expect(await atResult(...turn, command, requesting, says('Запустил'))).toBe('completed');
    });

    it('nor does the notice about a command that a restart cut off', async () => {
      expect(await atResult({ ...cutOff('b1'), tool_use_id: 'toolu_b1' }, ...emptyTurn)).toBe('completed');
    });

    it('nor a skill in a fork of its own that a slash command starts', async () => {
      // The CLI runs it itself: no call of the agent's, no request afterwards.
      const fork = started('a1', { task_type: 'local_agent' });
      const over = { type: 'system', subtype: 'task_notification', task_id: 'a1', status: 'completed' };
      expect(await atResult(init, fork, over, says('Ответ навыка', { num_turns: 0 }))).toBe('completed');
    });
  });
});
