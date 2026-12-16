import assert from 'node:assert/strict';
import test from 'node:test';

import {
  extractBaseUrlFromInput,
  extractDshAuthCookie,
  extractLaunchTokenFromInput,
  parseDshPeerPairingPayload,
} from '../dist/server/src/dsh-auth.js';
import {
  createSessionFoldState,
  extractDiffFromToolInput,
  foldSessionEventIntoState,
  foldStreamChunkIntoAttempt,
  mapDshToolToWorkStepKind,
} from '../dist/server/src/dsh-event-folder.js';
import {
  decodePeerCompositeId,
  encodePeerCompositeId,
  isValidPeerHostId,
  makeUnifiedSessionId,
  parseUnifiedSessionId,
} from '../dist/server/src/dsh-peer-ids.js';
import {
  classifyRpcError,
  parseMultipartRpcResponse,
} from '../dist/server/src/dsh-rpc-client.js';

test('dsh-peer-ids validates host IDs and round-trips composite and unified session IDs', () => {
  assert.equal(isValidPeerHostId('linux-box_01'), true);
  assert.equal(isValidPeerHostId('bad host!'), false);

  const comp = encodePeerCompositeId('linux-box', 'sess-123');
  assert.equal(comp, 'sess-123__linux-box');
  assert.deepEqual(decodePeerCompositeId(comp), { hostId: 'linux-box', rawId: 'sess-123' });
  assert.equal(decodePeerCompositeId('plain-id'), null);

  const unified = makeUnifiedSessionId('local', 'abc-def');
  assert.equal(unified, 'dsh:local:abc-def');
  assert.deepEqual(parseUnifiedSessionId(unified), { hostId: 'local', rawId: 'abc-def' });
  assert.equal(parseUnifiedSessionId('invalid'), null);
});

test('dsh-auth parses launch URLs, dsh-peer:// links, JSON payloads, and Set-Cookie headers', () => {
  const launchUrl = 'http://127.0.0.1:4920/?token=launch_secret_123';
  assert.equal(extractLaunchTokenFromInput(launchUrl), 'launch_secret_123');
  assert.equal(extractBaseUrlFromInput(launchUrl), 'http://127.0.0.1:4920');

  const parsedLaunch = parseDshPeerPairingPayload(launchUrl);
  assert.ok(parsedLaunch);
  assert.equal(parsedLaunch.mode, 'direct');
  assert.equal(parsedLaunch.baseUrl, 'http://127.0.0.1:4920');
  assert.equal(parsedLaunch.token, 'launch_secret_123');

  const peerDirect = 'dsh-peer://direct?url=https%3A%2F%2Flinux.ts.net%3A4920&token=tok_xyz&label=Linux';
  const parsedDirect = parseDshPeerPairingPayload(peerDirect);
  assert.ok(parsedDirect);
  assert.equal(parsedDirect.mode, 'peer');
  assert.equal(parsedDirect.kind, 'dsh-peer');
  assert.equal(parsedDirect.baseUrl, 'https://linux.ts.net:4920');
  assert.equal(parsedDirect.token, 'tok_xyz');

  const peerRelay = 'dsh-peer://pair?url=https%3A%2F%2Frelay.example.com&code=PAIR-9988';
  const parsedRelay = parseDshPeerPairingPayload(peerRelay);
  assert.ok(parsedRelay);
  assert.equal(parsedRelay.mode, 'peer');
  assert.equal(parsedRelay.kind, 'dsh-peer');
  assert.equal(parsedRelay.pairingCode, 'PAIR-9988');

  const cookie = extractDshAuthCookie([
    'other=1; Path=/',
    'dsh-auth-4920=sess_cookie_999; HttpOnly; SameSite=Lax; Path=/',
  ]);
  assert.equal(cookie, 'dsh-auth-4920=sess_cookie_999');
});

test('dsh-rpc-client classifies errors and parses multipart/form-data responses with binary attachments', () => {
  assert.equal(
    classifyRpcError({ code: 'gateway/invocation-unavailable', message: 'missing' }).code,
    'capability-unavailable',
  );
  assert.equal(
    classifyRpcError({ code: 'internal', message: 'unauth', status: 401 }).code,
    'unauthenticated',
  );

  const boundary = '----DSHTestBoundary123';
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const envelopeJson = JSON.stringify({ ok: true, value: { path: '/tmp/a.png', size: 8 } });
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="envelope"\r\nContent-Type: application/json\r\n\r\n${envelopeJson}\r\n`,
    ),
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    ),
    pngBytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);

  const parsed = parseMultipartRpcResponse(`multipart/form-data; boundary=${boundary}`, body);
  assert.deepEqual(parsed.envelope, { ok: true, value: { path: '/tmp/a.png', size: 8 } });
  assert.deepEqual(parsed.attachments.get('file'), pngBytes);
});

test('dsh-rpc-client parses Harness 0.1.7 metadata part and resolves attachment descriptors', () => {
  const boundary = '----DSHMetadataBoundary456';
  const payloadBytes = Buffer.from([0xde, 0xad, 0xbe, 0xef]);
  const metadata = JSON.stringify({
    ok: true,
    value: { bytes: null, size: payloadBytes.length },
    attachments: [{ path: ['value', 'bytes'], codec: 'raw', part: 'bytes-0' }],
  });
  // Harness 0.1.7 sends the envelope part as bare JSON named `metadata` (no Content-Type).
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="metadata"\r\n\r\n${metadata}\r\n`,
    ),
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="bytes-0"\r\n\r\n`,
    ),
    payloadBytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);

  const parsed = parseMultipartRpcResponse(`multipart/form-data; boundary=${boundary}`, body);
  // The protocol-level `attachments` list is stripped from the result envelope.
  assert.deepEqual(parsed.envelope, {
    ok: true,
    value: { bytes: null, size: payloadBytes.length },
  });
  assert.equal(parsed.attachments.get('bytes-0').equals(payloadBytes), true);
  assert.equal(parsed.attachments.get('value.bytes').equals(payloadBytes), true);
  assert.equal(parsed.attachments.get('value/bytes').equals(payloadBytes), true);
});

test('dsh-event-folder maps DSH tools, extracts diffs, and folds turns/todos/goals/planMode cleanly', () => {
  assert.equal(mapDshToolToWorkStepKind('bash'), 'bash');
  assert.equal(mapDshToolToWorkStepKind('read'), 'read');
  assert.equal(mapDshToolToWorkStepKind('edit'), 'edit');
  assert.equal(mapDshToolToWorkStepKind('grep'), 'grep');
  assert.equal(mapDshToolToWorkStepKind('web_search'), 'searchWeb');
  assert.equal(mapDshToolToWorkStepKind('subagent'), 'subagent');

  const diff = extractDiffFromToolInput('edit', {
    file_path: '/proj/app.ts',
    old_string: 'const a = 1;',
    new_string: 'const a = 2;',
  });
  assert.ok(diff && diff.includes('-const a = 1;') && diff.includes('+const a = 2;'));

  const state = createSessionFoldState('dsh:local:s1');

  // Fold user prompt
  foldSessionEventIntoState(state, {
    type: 'user/message',
    seq: 1,
    timestamp: '2026-12-16T10:00:00Z',
    data: { text: 'Refactor router' },
  });
  assert.equal(state.messages.length, 1);
  assert.equal(state.messages[0].role, 'user');
  assert.equal(state.messages[0].text, 'Refactor router');

  // Fold streaming text & reasoning chunks
  foldStreamChunkIntoAttempt(state, 'att-1', { type: 'reasoning-delta', text: 'Checking files...' });
  foldStreamChunkIntoAttempt(state, 'att-1', { type: 'text-delta', text: 'Sure, ' });
  foldStreamChunkIntoAttempt(state, 'att-1', { type: 'text-delta', text: 'done!' });
  const assistantMsg = state.messages.find((m) => m.role === 'assistant');
  assert.ok(assistantMsg);
  assert.equal(assistantMsg.thinking, 'Checking files...');
  assert.equal(assistantMsg.text, 'Sure, done!');

  // Fold todo update
  const todoDelta = foldSessionEventIntoState(state, {
    type: 'todo/write',
    seq: 4,
    data: {
      todos: [
        { content: 'Read code', status: 'completed' },
        { content: 'Write tests', status: 'in_progress' },
      ],
    },
  });
  assert.equal(todoDelta.todosChanged, true);
  assert.equal(state.todos.length, 2);

  // Fold goal update
  const goalDelta = foldSessionEventIntoState(state, {
    type: 'goal/change',
    seq: 5,
    data: {
      goal: {
        id: 'g-1',
        revision: 2,
        objective: 'Ship DSH Mobile',
        phase: 'active',
        round: 1,
        maxGoalRounds: 5,
      },
    },
  });
  assert.equal(goalDelta.goalChanged, true);
  assert.equal(state.goal?.objective, 'Ship DSH Mobile');
  assert.equal(state.goal?.phase, 'active');

  // Fold plan mode
  const planDelta = foldSessionEventIntoState(state, {
    type: 'plan/mode',
    seq: 6,
    data: { active: true, plan: '# Plan\n1. Do it', awaitingReview: true },
  });
  assert.equal(planDelta.planModeChanged, true);
  assert.equal(state.planMode?.active, true);
  assert.equal(state.planMode?.awaitingReview, true);
});

test('dsh-event-folder correlates tool/call with tool/result through data.message and v3 wrapper', () => {
  const state = createSessionFoldState('dsh:local:tools');
  foldSessionEventIntoState(state, {
    type: 'user/message',
    seq: 1,
    timestamp: '2026-12-16T10:00:00Z',
    data: { text: 'Run tools' },
  });

  // Durable tool call; initially running.
  foldSessionEventIntoState(state, {
    type: 'tool/call',
    seq: 2,
    data: { callId: 'call-read', name: 'read', arguments: { file_path: '/tmp/a.txt' }, turn: 1, step: 1 },
  });
  const msg = state.messages.find((m) => m.role === 'assistant');
  assert.ok(msg);
  let tool = msg.tools.find((t) => t.id === 'call-read');
  assert.ok(tool);
  assert.equal(tool.status, 'running');

  // `tool/result` carries the settled message body under `data.message` and is keyed by callId.
  const doneDelta = foldSessionEventIntoState(state, {
    type: 'tool/result',
    seq: 3,
    data: {
      turn: 1,
      step: 1,
      message: {
        id: 'host-tool-result-1',
        toolCallId: 'call-read',
        isError: false,
        content: [{ type: 'text', text: 'alpha contents' }],
      },
    },
  });
  assert.equal(doneDelta.sessionChanged, true);
  tool = state.messages.find((m) => m.id === msg.id).tools.find((t) => t.id === 'call-read');
  assert.equal(tool.status, 'done');
  assert.equal(tool.output, 'alpha contents');

  // v3 wrapper nests the body blocks inside a `tool-result` content block.
  foldSessionEventIntoState(state, {
    type: 'tool/call',
    seq: 4,
    data: { callId: 'call-bash', name: 'bash', arguments: { command: 'false' }, turn: 1, step: 1 },
  });
  assert.equal(
    state.messages.find((m) => m.id === msg.id).tools.find((t) => t.id === 'call-bash').status,
    'running',
  );
  foldSessionEventIntoState(state, {
    type: 'tool/result',
    seq: 5,
    data: {
      turn: 1,
      step: 1,
      message: {
        id: 'host-tool-result-2',
        content: [
          {
            type: 'tool-result',
            toolCallId: 'call-bash',
            isError: true,
            content: [{ type: 'text', text: 'permission denied' }],
          },
        ],
      },
    },
  });
  tool = state.messages.find((m) => m.id === msg.id).tools.find((t) => t.id === 'call-bash');
  assert.equal(tool.status, 'error');
  assert.equal(tool.output, 'permission denied');
});

test('dsh-event-folder maps A2UI ask statuses (answered/skipped/timed_out)', () => {
  const cases = [
    { hostStatus: 'answered', expectedStatus: 'submitted', expectedAnswered: true },
    { hostStatus: 'skipped', expectedStatus: 'skipped', expectedAnswered: true },
    { hostStatus: 'timed_out', expectedStatus: 'timeout', expectedAnswered: false },
  ];

  for (const [idx, c] of cases.entries()) {
    const state = createSessionFoldState(`dsh:local:a2ui-${c.hostStatus}`);
    const callId = `call-a2ui-${idx}`;
    foldSessionEventIntoState(state, {
      type: 'user/message',
      seq: 1,
      data: { text: 'Ask me' },
    });
    foldSessionEventIntoState(state, {
      type: 'tool/call',
      seq: 2,
      data: {
        callId,
        name: 'a2ui_ask',
        arguments: JSON.stringify({ ui: '<Card />', title: 'Pick one' }),
        turn: 1,
        step: 1,
      },
    });
    const delta = foldSessionEventIntoState(state, {
      type: 'tool/result',
      seq: 3,
      data: {
        turn: 1,
        step: 1,
        meta: {
          kind: 'dsh-a2ui-ask',
          status: c.hostStatus,
          title: 'Pick one',
          messages: [{ surfaceId: 'surface-1', components: [] }],
        },
        message: { toolCallId: callId, content: [] },
      },
    });
    assert.ok(delta.a2uiCard, `expected settled A2UI card for ${c.hostStatus}`);
    assert.equal(delta.a2uiCard.toolCallId, callId);
    assert.equal(delta.a2uiCard.isAsk, true);
    assert.equal(delta.a2uiCard.askStatus, c.expectedStatus);
    assert.equal(delta.a2uiCard.answered, c.expectedAnswered);
    const card = state.a2uiCardsByCallId.get(callId);
    assert.ok(card);
    assert.equal(card.askStatus, c.expectedStatus);
    assert.equal(card.answered, c.expectedAnswered);
  }
});

test('dsh-event-folder preserves each multi-step assistant/message and its hostMessageId', () => {
  const state = createSessionFoldState('dsh:local:multi-step');
  foldSessionEventIntoState(state, {
    type: 'user/message',
    seq: 1,
    data: { text: 'Do two steps' },
  });
  foldSessionEventIntoState(state, {
    type: 'assistant/message',
    seq: 2,
    timestamp: '2026-12-16T10:00:01Z',
    data: {
      turn: 1,
      step: 1,
      message: { id: 'host-msg-step-1', content: [{ type: 'text', text: 'First step' }] },
    },
  });
  foldSessionEventIntoState(state, {
    type: 'assistant/message',
    seq: 3,
    timestamp: '2026-12-16T10:00:02Z',
    data: {
      turn: 1,
      step: 2,
      message: { id: 'host-msg-step-2', content: [{ type: 'text', text: 'Second step' }] },
    },
  });

  const assistants = state.messages.filter((m) => m.role === 'assistant');
  assert.equal(assistants.length, 2);
  assert.notEqual(assistants[0].id, assistants[1].id);
  assert.equal(assistants[0].hostMessageId, 'host-msg-step-1');
  assert.equal(assistants[0].text, 'First step');
  assert.equal(assistants[1].hostMessageId, 'host-msg-step-2');
  assert.equal(assistants[1].text, 'Second step');
});

test('dsh-event-folder handles goal complete/blockedReason object/clear tombstone', () => {
  const state = createSessionFoldState('dsh:local:goals');
  foldSessionEventIntoState(state, {
    type: 'goal/change',
    seq: 1,
    data: {
      goal: {
        id: 'g-1',
        revision: 1,
        objective: 'Ship DSH Mobile',
        phase: 'active',
        round: 1,
        maxGoalRounds: 5,
      },
    },
  });
  assert.equal(state.goal?.phase, 'active');

  const completeDelta = foldSessionEventIntoState(state, {
    type: 'goal/change',
    seq: 2,
    data: {
      goal: { id: 'g-1', revision: 2, objective: 'Ship DSH Mobile', phase: 'complete' },
    },
  });
  assert.equal(completeDelta.goalChanged, true);
  assert.equal(state.goal?.phase, 'completed');
  assert.equal(state.goal?.objective, 'Ship DSH Mobile');

  const blockedDelta = foldSessionEventIntoState(state, {
    type: 'goal/change',
    seq: 3,
    data: {
      goal: {
        id: 'g-1',
        revision: 3,
        objective: 'Ship DSH Mobile',
        phase: 'blocked',
        blockedReason: { code: 'NEEDS_APPROVAL', message: 'Waiting on approval' },
      },
    },
  });
  assert.equal(blockedDelta.goalChanged, true);
  assert.equal(state.goal?.phase, 'blocked');
  assert.equal(state.goal?.blockedReason, 'Waiting on approval');
  assert.equal(state.goal?.blockedReasonCode, 'NEEDS_APPROVAL');

  const clearDelta = foldSessionEventIntoState(state, {
    type: 'goal/change',
    seq: 4,
    data: { operation: 'clear', goal: null },
  });
  assert.equal(clearDelta.goalChanged, true);
  assert.equal(state.goal, null);
});

test('dsh-event-folder folds compaction/summary content blocks and ignores compaction/end', () => {
  const state = createSessionFoldState('dsh:local:compaction');
  foldSessionEventIntoState(state, {
    type: 'user/message',
    seq: 1,
    data: { text: 'Long conversation' },
  });

  const summaryDelta = foldSessionEventIntoState(state, {
    type: 'compaction/summary',
    seq: 10,
    timestamp: '2026-12-16T10:05:00Z',
    data: {
      summary: [
        { type: 'text', text: 'Earlier work ' },
        { type: 'text', text: 'compacted' },
      ],
      shadowedSeqs: [1, 2, 3],
      shadowedTokenCount: 900,
      beforeTokens: 12000,
      afterTokens: 800,
    },
  });
  assert.equal(summaryDelta.sessionChanged, true);
  const compactMsg = state.messages.find((m) => m.compactionInfo);
  assert.ok(compactMsg);
  assert.equal(compactMsg.compactionInfo.summary, 'Earlier work compacted');
  assert.equal(compactMsg.compactionInfo.summarizedSteps, 3);
  assert.equal(compactMsg.compactionInfo.savedTokens, 900);
  assert.equal(compactMsg.compactionInfo.beforeTokens, 12000);
  assert.equal(compactMsg.compactionInfo.afterTokens, 800);
  assert.ok(compactMsg.segments.some((s) => s.kind === 'compaction'));

  const messagesBeforeEnd = state.messages.length;
  const assistantBeforeEnd = state.messages.filter((m) => m.role === 'assistant').length;
  const endDelta = foldSessionEventIntoState(state, {
    type: 'compaction/end',
    seq: 11,
    data: {},
  });
  assert.equal(endDelta.sessionChanged, false);
  assert.equal(state.messages.length, messagesBeforeEnd);
  assert.equal(state.messages.filter((m) => m.role === 'assistant').length, assistantBeforeEnd);
});
