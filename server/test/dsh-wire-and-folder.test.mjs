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
  assert.equal(parsedDirect.mode, 'direct');
  assert.equal(parsedDirect.baseUrl, 'https://linux.ts.net:4920');
  assert.equal(parsedDirect.token, 'tok_xyz');

  const peerRelay = 'dsh-peer://pair?url=https%3A%2F%2Frelay.example.com&code=PAIR-9988';
  const parsedRelay = parseDshPeerPairingPayload(peerRelay);
  assert.ok(parsedRelay);
  assert.equal(parsedRelay.mode, 'relay');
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
