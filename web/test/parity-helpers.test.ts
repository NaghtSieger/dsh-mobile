import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aggregateA2uiDockSurfaces,
  assignSessionGroup,
  buildAuthenticatedMediaSrc,
  buildBrowserPreviewWsUrl,
  buildPlanProceedPrompt,
  buildSimpleLineDiff,
  computeWordDiffTokens,
  extractConversationTurns,
  extractMarkdownHeadings,
  filterMentions,
  filterSlashCommands,
  findConversationMatches,
  findTextLineMatches,
  formatCortexStepSummary,
  formatCountdownRemaining,
  formatElapsedSeconds,
  formatReviewCommentsPrompt,
  fuzzyFilterCommandPalette,
  markAllSessionsRead,
  matchGlobalShortcut,
  mergeSlashCommands,
  moveItemInCustomOrder,
  normalizeCortexStepKind,
  paginateItems,
  parseDiffForView,
  parseKeyValueLines,
  parseLocalhostPreviewTarget,
  partitionGitFiles,
  queueReducer,
  rewritePreviewUrlForHost,
  shouldDispatchImmediately,
  shouldSendOnKeyDown,
  sortAndGroupSessions,
} from '../src/parityHelpers.ts';
import { readFileAsAttachment } from '../src/utils.ts';
import type {
  A2UICardData,
  CortexStepKind,
  GitChangedFile,
  MentionItem,
  QueuedMessage,
  ReviewComment,
  SlashCommandItem,
} from '../src/types.ts';

test('sortAndGroupSessions supports last_updated, last_user_prompt, size, custom sort and none/workspace/host/groupId grouping', () => {
  const sessions = [
    {
      id: 's1',
      hostId: 'h1',
      hostName: 'Mac',
      title: 'Alpha',
      workspace: '/proj/a',
      groupId: 'ui',
      pinned: false,
      unread: true,
      archived: false,
      sizeBytes: 1200,
      updatedAt: '2026-12-05T10:00:00Z',
      messages: [
        { id: 'm1', role: 'user' as const, time: '09:00', timestamp: '2026-12-05T09:00:00Z', text: 'first' },
        { id: 'm2', role: 'assistant' as const, time: '09:01', timestamp: '2026-12-05T10:00:00Z', text: 'reply' },
      ],
    },
    {
      id: 's2',
      hostId: 'h2',
      hostName: 'Linux',
      title: 'Beta',
      workspace: '/proj/b',
      groupId: 'backend',
      pinned: true,
      unread: false,
      archived: false,
      sizeBytes: 9800,
      updatedAt: '2026-12-05T09:30:00Z',
      messages: [
        { id: 'm3', role: 'user' as const, time: '09:29', timestamp: '2026-12-05T09:29:00Z', text: 'second' },
      ],
    },
    {
      id: 's3',
      hostId: 'h1',
      hostName: 'Mac',
      title: 'Gamma',
      workspace: '/proj/a',
      pinned: false,
      unread: false,
      archived: false,
      sizeBytes: 4500,
      updatedAt: '2026-12-05T08:00:00Z',
      messages: [],
    },
  ];

  // last_user_prompt puts s2 (09:29) before s1 (09:00)
  const byPrompt = sortAndGroupSessions(sessions, {
    sortBy: 'last_user_prompt',
    groupBy: 'none',
    customOrder: [],
  });
  assert.deepEqual(
    byPrompt.flatMap((g) => g.sessions.map((s) => s.id)),
    ['s2', 's1', 's3'],
  );

  // size sort puts s2 (9800) -> s3 (4500) -> s1 (1200)
  const bySize = sortAndGroupSessions(sessions, { sortBy: 'size', groupBy: 'none' });
  assert.deepEqual(
    bySize[0].sessions.map((s) => s.id),
    ['s2', 's3', 's1'],
  );

  // custom sort respects customOrder first, then updatedAt
  const byCustom = sortAndGroupSessions(sessions, {
    sortBy: 'custom',
    groupBy: 'none',
    customOrder: ['s3', 's1'],
  });
  assert.deepEqual(
    byCustom[0].sessions.map((s) => s.id),
    ['s3', 's1', 's2'],
  );

  // groupBy workspace groups s1 + s3 under /proj/a and s2 under /proj/b
  const byWorkspace = sortAndGroupSessions(sessions, { sortBy: 'last_updated', groupBy: 'workspace' });
  assert.equal(byWorkspace.length, 2);
  assert.equal(byWorkspace.find((g) => g.key === '/proj/a')?.sessions.length, 2);

  // groupBy host groups h1 and h2
  const byHost = sortAndGroupSessions(sessions, { sortBy: 'last_updated', groupBy: 'host' });
  assert.equal(byHost.length, 2);
  assert.equal(byHost.find((g) => g.key === 'h1')?.sessions.length, 2);

  // groupBy groupId puts ungrouped sessions under '未分组'
  const byGroupId = sortAndGroupSessions(sessions, { sortBy: 'last_updated', groupBy: 'groupId' });
  assert.ok(byGroupId.some((g) => g.key === 'ui'));
  assert.ok(byGroupId.some((g) => g.key === 'backend'));
  assert.ok(byGroupId.some((g) => g.key === '__ungrouped__'));

  // markAllSessionsRead & assignSessionGroup
  const readAll = markAllSessionsRead(sessions, 'h1');
  assert.equal(readAll.find((s) => s.id === 's1')?.unread, false);
  const reassigned = assignSessionGroup(sessions, 's3', 'ops');
  assert.equal(reassigned.find((s) => s.id === 's3')?.groupId, 'ops');
});

test('queueReducer and shouldDispatchImmediately handle queue CRUD, reorder, and delivery strategies', () => {
  const q1: QueuedMessage = {
    id: 'q1',
    text: 'run tests',
    createdAt: '2026-12-05T10:00:00Z',
    status: 'queued',
  };
  const q2: QueuedMessage = {
    id: 'q2',
    text: 'fix lint',
    createdAt: '2026-12-05T10:00:05Z',
    status: 'queued',
  };

  let state = queueReducer([], { type: 'enqueue', item: q1 });
  state = queueReducer(state, { type: 'enqueue', item: q2 });
  assert.equal(state.length, 2);

  state = queueReducer(state, { type: 'reorder', orderedIds: ['q2', 'q1'] });
  assert.deepEqual(state.map((x) => x.id), ['q2', 'q1']);

  state = queueReducer(state, { type: 'update', id: 'q1', text: 'run all tests' });
  assert.equal(state[1].text, 'run all tests');

  state = queueReducer(state, { type: 'mark_sending', id: 'q1' });
  assert.equal(state[1].status, 'sending');

  state = queueReducer(state, { type: 'remove', id: 'q2' });
  assert.equal(state.length, 1);

  state = queueReducer(state, { type: 'replace_all', items: [q2] });
  assert.deepEqual(state.map((x) => x.id), ['q2']);

  assert.equal(shouldDispatchImmediately(true, 'queue'), false);
  assert.equal(shouldDispatchImmediately(true, 'send_immediately'), true);
  assert.equal(shouldDispatchImmediately(false, 'queue'), true);
});

test('filterMentions and filterSlashCommands support @skill and /builtin /workflow /skill /mcp', () => {
  const mentions: MentionItem[] = [
    { kind: 'file', label: 'ChatScreen.tsx', value: 'web/src/components/ChatScreen.tsx', detail: 'web/src/components' },
    { kind: 'folder', label: 'components', value: 'web/src/components', detail: 'folder' },
    { kind: 'conversation', label: 'Deploy Fix', value: 'Deploy Fix', detail: 'Linux' },
    { kind: 'skill', label: 'tdd', value: 'skills/tdd/SKILL.md', detail: 'Test-driven workflow' },
  ];

  const skillHits = filterMentions(mentions, 'tdd');
  assert.equal(skillHits.length, 1);
  assert.equal(skillHits[0].kind, 'skill');

  const commands: SlashCommandItem[] = [
    { name: '/plan', description: 'Create implementation plan', source: 'builtin' },
    { name: '/deploy-linux', description: 'Deploy to Workstation-Linux', source: 'workflow' },
    { name: '/tdd', description: 'Run red-green-refactor loop', source: 'skill', pluginName: 'global' },
    { name: '/mcp:chrome:snapshot', description: 'Take DOM snapshot', source: 'mcp', pluginName: 'chrome' },
  ];

  const merged = mergeSlashCommands(commands, [
    { name: 'compact', description: 'Compact context', source: 'acp' },
  ]);
  assert.ok(merged.some((c) => c.name === '/compact'));

  const wfHits = filterSlashCommands(merged, 'deploy');
  assert.equal(wfHits[0].source, 'workflow');
  const mcpHits = filterSlashCommands(merged, 'snapshot');
  assert.equal(mcpHits[0].source, 'mcp');
});

test('normalizeCortexStepKind and formatCortexStepSummary cover all 22 official CortexStep kinds and elapsed badges', () => {
  const all22: CortexStepKind[] = [
    'agencyToolCall',
    'askQuestion',
    'browserSubagent',
    'checkpoint',
    'clickBrowserPixel',
    'codeAction',
    'codeSearch',
    'ephemeralMessage',
    'errorMessage',
    'find',
    'generateImage',
    'generic',
    'grepSearch',
    'invokeSubagent',
    'listDirectory',
    'mcpTool',
    'openBrowserUrl',
    'plannerResponse',
    'runCommand',
    'systemMessage',
    'userInput',
    'viewFile',
  ];

  for (const kind of all22) {
    assert.equal(normalizeCortexStepKind(kind), kind);
    const summary = formatCortexStepSummary({
      id: `id-${kind}`,
      name: kind,
      stepKind: kind,
      target: 'src/app.ts',
      status: 'done',
    });
    assert.ok(summary.badge.length > 0, `Expected non-empty badge for ${kind}`);
    assert.ok(summary.title.length > 0, `Expected non-empty title for ${kind}`);
  }

  assert.equal(normalizeCortexStepKind(undefined, 'bash', 'run_command'), 'runCommand');
  assert.equal(normalizeCortexStepKind(undefined, 'grep_search', 'search'), 'grepSearch');
  assert.equal(normalizeCortexStepKind(undefined, 'read_file', 'read'), 'viewFile');
  assert.equal(normalizeCortexStepKind(undefined, 'edit_file', 'edit'), 'codeAction');
  assert.equal(normalizeCortexStepKind(undefined, 'mcp:chrome:click', 'mcp'), 'mcpTool');

  assert.equal(formatElapsedSeconds(12400), '12.4s');
  assert.equal(formatElapsedSeconds(500), '0.5s');
  assert.equal(formatElapsedSeconds(65000), '1m 5s');
});

test('parseDiffForView generates unified & split rows, intra-line word-diff tokens, untracked fallback, and review comment prompts', () => {
  const rawDiff = [
    'diff --git a/src/a.ts b/src/a.ts',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -10,3 +10,4 @@',
    ' const a = 1;',
    '-const b = 2;',
    '+const b = 3;',
    '+const c = 4;',
  ].join('\n');

  const parsed = parseDiffForView(rawDiff);
  assert.ok(parsed.unified.some((l) => l.type === 'hunk'));
  assert.ok(parsed.unified.some((l) => l.type === 'del' && l.oldLine === 11));
  assert.ok(parsed.unified.some((l) => l.type === 'add' && l.newLine === 11));

  // Split pairs -const b = 2 with +const b = 3 on same row with intra-line word-diff tokens
  const pairedRow = parsed.split.find((r) => r.left?.text.includes('const b = 2'));
  assert.ok(pairedRow);
  assert.ok(pairedRow.right?.text.includes('const b = 3'));
  assert.ok(pairedRow.left?.tokens?.some((t) => t.changed && t.text === '2'));
  assert.ok(pairedRow.right?.tokens?.some((t) => t.changed && t.text === '3'));
  assert.ok(pairedRow.left?.tokens?.some((t) => !t.changed && t.text.includes('const b = ')));

  const extraAddRow = parsed.split.find((r) => r.right?.text.includes('const c = 4'));
  assert.ok(extraAddRow);
  assert.equal(extraAddRow.left, null);

  // Raw untracked file lines without @@ or diff headers render as 1-based additions instead of line 0 deletions
  const untrackedRaw = '# New Notes\n- bullet item one\n- bullet item two';
  const untrackedParsed = parseDiffForView(untrackedRaw);
  assert.equal(untrackedParsed.unified.length, 3);
  assert.ok(untrackedParsed.unified.every((l) => l.type === 'add'));
  assert.equal(untrackedParsed.unified[1].newLine, 2);
  assert.equal(untrackedParsed.split[1].right?.text, '- bullet item one');

  // Direct computeWordDiffTokens check
  const wordDiff = computeWordDiffTokens('return foo + bar;', 'return baz + bar;');
  assert.ok(wordDiff.oldTokens.some((t) => t.changed && t.text === 'foo'));
  assert.ok(wordDiff.newTokens.some((t) => t.changed && t.text === 'baz'));

  const comments: ReviewComment[] = [
    {
      id: 'c1',
      targetType: 'diff',
      path: 'src/a.ts',
      line: 11,
      side: 'left',
      snippet: 'const b = 2;',
      text: 'Prefer readonly constant',
      createdAt: '2026-12-05T10:00:00Z',
    },
  ];
  const prompt = formatReviewCommentsPrompt(comments);
  assert.ok(prompt.includes('src/a.ts:11 (old)'));
  assert.ok(prompt.includes('Prefer readonly constant'));

  const proceedPrompt = buildPlanProceedPrompt('implementation_plan.md', comments);
  assert.ok(proceedPrompt.includes('Proceed with the implementation plan (implementation_plan.md)'));
  assert.ok(proceedPrompt.includes('Prefer readonly constant'));
  assert.equal(
    buildPlanProceedPrompt('implementation_plan.md', []),
    'Proceed with the implementation plan (implementation_plan.md).',
  );
});

test('buildSimpleLineDiff, extractMarkdownHeadings, and findTextLineMatches power artifact revisions, TOC, and in-file search', () => {
  const rev1 = '# Plan\n1. Read config\n2. Build server';
  const rev2 = '# Plan\n1. Read host config\n2. Build server\n3. Run tests';
  const revDiff = buildSimpleLineDiff(rev1, rev2, 'v1/plan.md', 'v2/plan.md');
  const parsedRev = parseDiffForView(revDiff);
  assert.ok(parsedRev.unified.some((l) => l.type === 'del' && l.text.includes('Read config')));
  assert.ok(parsedRev.unified.some((l) => l.type === 'add' && l.text.includes('Read host config')));
  assert.ok(parsedRev.unified.some((l) => l.type === 'add' && l.text.includes('Run tests')));

  // Fenced-code-aware heading extractor ignores `# shell comment` inside code blocks
  const md = [
    '# Overview',
    'Intro text',
    '```bash',
    '# Not a heading inside fence',
    'npm test',
    '```',
    '## Step 1: `Setup`',
    '~~~python',
    '# Also ignored inside tilde fence',
    '~~~',
    '### Deep Dive',
  ].join('\n');
  const toc = extractMarkdownHeadings(md);
  assert.deepEqual(
    toc.map((h) => ({ level: h.level, text: h.text, line: h.line })),
    [
      { level: 1, text: 'Overview', line: 1 },
      { level: 2, text: 'Step 1: Setup', line: 7 },
      { level: 3, text: 'Deep Dive', line: 11 },
    ],
  );

  // In-file & in-artifact search supports caseSensitive, wholeWord, and regex safely
  const searchDoc = 'const foo = 1;\nconst foobar = 2;\nconst FOO = 3;';
  assert.equal(findTextLineMatches(searchDoc, 'foo').length, 3);
  assert.equal(findTextLineMatches(searchDoc, 'foo', { caseSensitive: true }).length, 2);
  assert.equal(findTextLineMatches(searchDoc, 'foo', { wholeWord: true, caseSensitive: true }).length, 1);
  assert.equal(findTextLineMatches(searchDoc, 'foo(?:bar)?', { regex: true, caseSensitive: true }).length, 2);
  // Invalid regex returns [] instead of throwing
  assert.deepEqual(findTextLineMatches(searchDoc, '[unclosed', { regex: true }), []);
});

test('partitionGitFiles, paginateItems, rewritePreviewUrlForHost, aggregateA2uiDockSurfaces, and formatCountdownRemaining handle workbench parity', () => {
  const gitFiles: GitChangedFile[] = [
    { path: 'staged.ts', status: 'M ', indexStatus: 'M', worktreeStatus: ' ', adds: 5, dels: 1 },
    { path: 'unstaged.ts', status: ' M', indexStatus: ' ', worktreeStatus: 'M', adds: 2, dels: 3 },
    { path: 'both.ts', status: 'MM', indexStatus: 'M', worktreeStatus: 'M', adds: 4, dels: 2 },
    { path: 'new.ts', status: '??', indexStatus: '?', worktreeStatus: '?', untracked: true, adds: 10, dels: 0 },
  ];
  const parts = partitionGitFiles(gitFiles);
  assert.deepEqual(parts.staged.map((f) => f.path), ['staged.ts', 'both.ts']);
  assert.deepEqual(parts.unstaged.map((f) => f.path), ['unstaged.ts', 'both.ts']);
  assert.deepEqual(parts.untracked.map((f) => f.path), ['new.ts']);

  const many = Array.from({ length: 245 }, (_, i) => `file-${i}.ts`);
  const page = paginateItems(many, 200);
  assert.equal(page.visible.length, 200);
  assert.equal(page.remaining, 45);

  // Host loopback preview URL auto-rewriting
  const p1 = parseLocalhostPreviewTarget('http://localhost:5173/dashboard?tab=1');
  assert.equal(p1.isLocalhost, true);
  assert.equal(p1.port, 5173);
  assert.equal(p1.subPath, '/dashboard?tab=1');

  const rewritten = rewritePreviewUrlForHost(
    'http://127.0.0.1:3000/api/status',
    'linux-box',
    (h, port, sub) => `/api/preview-proxy/${h}/${port}${sub}?ticket=t1`,
  );
  assert.equal(rewritten.proxied, true);
  assert.equal(rewritten.port, 3000);
  assert.equal(rewritten.url, '/api/preview-proxy/linux-box/3000/api/status?ticket=t1');

  const external = rewritePreviewUrlForHost(
    'https://example.com/docs',
    'linux-box',
    (h, port, sub) => `/api/preview-proxy/${h}/${port}${sub}`,
  );
  assert.equal(external.proxied, false);
  assert.equal(external.url, 'https://example.com/docs');

  // A2UI dock surface patching & deletion
  const cards: A2UICardData[] = [
    {
      id: 'c1',
      toolName: 'a2ui_dock',
      renderer: 'core',
      surfaceId: 'metrics',
      title: 'Metrics v1',
      payload: { cpu: 40, mem: 60 },
      createdAt: '2026-12-07T00:00:00Z',
    },
    {
      id: 'c2',
      toolName: 'a2ui_dock',
      renderer: 'app',
      surfaceId: 'metrics',
      update: true,
      payload: { cpu: 75 },
      createdAt: '2026-12-07T00:01:00Z',
    },
    {
      id: 'c3',
      toolName: 'a2ui_dock',
      renderer: 'app',
      surfaceId: 'temp',
      payload: { ok: true },
      createdAt: '2026-12-07T00:02:00Z',
    },
    {
      id: 'c4',
      toolName: 'a2ui_dock',
      renderer: 'app',
      deleteSurface: 'temp',
      payload: {},
      createdAt: '2026-12-07T00:03:00Z',
    },
  ];
  const docked = aggregateA2uiDockSurfaces(cards);
  assert.equal(docked.length, 1);
  assert.equal(docked[0].surfaceId, 'metrics');
  assert.equal(docked[0].renderer, 'app');
  assert.deepEqual(docked[0].payload, { cpu: 75, mem: 60 });

  assert.equal(formatCountdownRemaining(45), '45s left');
  assert.equal(formatCountdownRemaining(3540), '59m left');
  assert.equal(formatCountdownRemaining(3665), '1h 01m left');
  assert.equal(formatCountdownRemaining(0), '已到期');
});

test('aggregateA2uiDockSurfaces recognizes DSH placement dock as well as legacy aux_pane and a2ui_dock', () => {
  const cards: A2UICardData[] = [
    {
      id: 'dock-1',
      toolName: 'a2ui_render',
      renderer: 'core',
      surfaceId: 'dsh-dock',
      placement: 'dock',
      payload: { mode: 'dock' },
      createdAt: '2026-12-07T00:00:00Z',
    },
    {
      id: 'aux-1',
      toolName: 'a2ui_render',
      renderer: 'core',
      surfaceId: 'legacy-aux',
      placement: 'aux_pane',
      payload: { mode: 'aux' },
      createdAt: '2026-12-07T00:00:01Z',
    },
    {
      id: 'inline-1',
      toolName: 'a2ui_render',
      renderer: 'core',
      surfaceId: 'inline-answer',
      placement: 'answer',
      payload: { mode: 'answer' },
      createdAt: '2026-12-07T00:00:02Z',
    },
    {
      id: 'dock-update',
      toolName: 'a2ui_render',
      renderer: 'app',
      surfaceId: 'dsh-dock',
      placement: 'dock',
      update: true,
      payload: { status: 'updated' },
      createdAt: '2026-12-07T00:00:03Z',
    },
  ];

  const docked = aggregateA2uiDockSurfaces(cards);
  assert.deepEqual(
    docked.map((card) => card.surfaceId).sort(),
    ['dsh-dock', 'legacy-aux'],
  );
  const dockSurface = docked.find((card) => card.surfaceId === 'dsh-dock')!;
  assert.deepEqual(dockSurface.payload, { mode: 'dock', status: 'updated' });
  assert.equal(dockSurface.renderer, 'app');
  assert.equal(dockSurface.placement, 'aux_pane');
  assert.equal(
    docked.some((card) => card.surfaceId === 'inline-answer'),
    false,
  );
});

test('buildBrowserPreviewWsUrl binds sessionId and prefers ticket over master token', () => {
  // BrowserPreview WS URL includes sessionId and prefers ticket over master token
  const wsUrl = buildBrowserPreviewWsUrl(
    { serverUrl: 'https://dsh-box.ts.net', token: 'master_secret' },
    {
      hostId: 'mac-local',
      sessionId: 'dsh:mac-local:conv-uuid-1',
      url: 'http://localhost:3000',
      ticket: 'agt_ws_123',
    },
  );
  assert.equal(
    wsUrl,
    'wss://dsh-box.ts.net/ws/browser-preview?hostId=mac-local&url=http%3A%2F%2Flocalhost%3A3000&width=1280&height=800&sessionId=dsh%3Amac-local%3Aconv-uuid-1&ticket=agt_ws_123',
  );
  assert.equal(wsUrl.includes('master_secret'), false);
});

test('fuzzyFilterCommandPalette, matchGlobalShortcut, and shouldSendOnKeyDown handle shortcuts and send strategies', () => {
  const entries = [
    { id: 'conv-1', kind: 'session' as const, title: 'Fix Auth Flow', subtitle: 'Mac · ENDLINK' },
    { id: 'cmd-plan', kind: 'command' as const, title: '/plan', subtitle: 'Plan mode' },
    { id: 'act-new', kind: 'action' as const, title: '新建会话', subtitle: 'New Session' },
  ];
  const filtered = fuzzyFilterCommandPalette(entries, 'auth');
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].id, 'conv-1');

  assert.equal(matchGlobalShortcut({ key: 'k', metaKey: true, ctrlKey: false, shiftKey: false }), 'command_palette');
  assert.equal(matchGlobalShortcut({ key: 'b', metaKey: true, ctrlKey: false, shiftKey: false }), 'toggle_sidebar');
  assert.equal(matchGlobalShortcut({ key: 'j', metaKey: true, ctrlKey: false, shiftKey: false }), 'toggle_terminal');
  assert.equal(
    matchGlobalShortcut({ key: 'o', metaKey: true, ctrlKey: false, shiftKey: false, altKey: true }),
    'toggle_overview',
  );
  assert.equal(matchGlobalShortcut({ key: 'n', metaKey: true, ctrlKey: false, shiftKey: false }), 'new_session');
  assert.equal(matchGlobalShortcut({ key: '/', metaKey: true, ctrlKey: false, shiftKey: false }), 'shortcuts_help');

  assert.equal(
    shouldSendOnKeyDown({
      key: 'Enter',
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      isComposing: false,
      isTouchDevice: false,
      shortcut: 'enter',
      enterToSendOnMobile: false,
    }),
    true,
  );
  assert.equal(
    shouldSendOnKeyDown({
      key: 'Enter',
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      isComposing: false,
      isTouchDevice: true,
      shortcut: 'enter',
      enterToSendOnMobile: false,
    }),
    false,
  );
  assert.equal(
    shouldSendOnKeyDown({
      key: 'Enter',
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      isComposing: false,
      isTouchDevice: true,
      shortcut: 'enter',
      enterToSendOnMobile: true,
    }),
    true,
  );
  assert.equal(
    shouldSendOnKeyDown({
      key: 'Enter',
      shiftKey: false,
      metaKey: true,
      ctrlKey: false,
      isComposing: false,
      isTouchDevice: false,
      shortcut: 'modEnter',
      enterToSendOnMobile: false,
    }),
    true,
  );
  assert.equal(
    shouldSendOnKeyDown({
      key: 'Enter',
      shiftKey: false,
      metaKey: false,
      ctrlKey: false,
      isComposing: false,
      isTouchDevice: false,
      shortcut: 'modEnter',
      enterToSendOnMobile: false,
    }),
    false,
  );
});

test('extractConversationTurns and findConversationMatches index turns and search hits cleanly', () => {
  const messages = [
    { id: 'u1', role: 'user' as const, time: '10:00', text: 'Check WebSocket reconnect' },
    { id: 'a1', role: 'assistant' as const, time: '10:01', text: 'WebSocket backoff uses exponential delay', thinking: 'inspect ws.ts' },
    { id: 'u2', role: 'user' as const, time: '10:02', text: 'Add terminal support' },
    { id: 'a2', role: 'assistant' as const, time: '10:03', text: 'Added /ws/terminal and WebSocket PTY' },
  ];

  const turns = extractConversationTurns(messages);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].turnIndex, 1);
  assert.equal(turns[0].userMessageId, 'u1');
  assert.equal(turns[1].turnIndex, 2);

  const matches = findConversationMatches(messages, 'websocket');
  assert.deepEqual(
    matches.map((m) => m.messageId),
    ['u1', 'a1', 'a2'],
  );
});

test('buildAuthenticatedMediaSrc prefers short-lived ticket over master token, and helpers work cleanly', async () => {
  assert.equal(
    buildAuthenticatedMediaSrc('https://srv.ts.net', 'tok123', '/api/media?hostId=h1&path=%2Fa.png'),
    'https://srv.ts.net/api/media?hostId=h1&path=%2Fa.png&token=tok123',
  );
  assert.equal(
    buildAuthenticatedMediaSrc('https://srv.ts.net', 'tok123', '/api/media?hostId=h1&path=%2Fa.png&token=tok123', 'agt_short_1'),
    'https://srv.ts.net/api/media?hostId=h1&path=%2Fa.png&ticket=agt_short_1',
  );
  assert.equal(
    buildAuthenticatedMediaSrc('', 'tok123', '/api/media?hostId=h1&path=%2Fa.png&token=old'),
    '/api/media?hostId=h1&path=%2Fa.png&token=old',
  );

  assert.deepEqual(
    moveItemInCustomOrder(['s1', 's2', 's3'], ['s1', 's2', 's3'], 's3', 'up'),
    ['s1', 's3', 's2'],
  );
  assert.deepEqual(
    moveItemInCustomOrder([], ['s1', 's2'], 's1', 'down'),
    ['s2', 's1'],
  );

  assert.deepEqual(parseKeyValueLines('FOO=bar\nAuthorization: Bearer abc'), {
    FOO: 'bar',
    Authorization: 'Bearer abc',
  });
  assert.deepEqual(parseKeyValueLines('{"X-Key": "123"}'), { 'X-Key': '123' });

  const pdfBytes = new TextEncoder().encode('%PDF-1.4\nhello');
  const att = await readFileAsAttachment({
    name: 'spec.pdf',
    type: 'application/pdf',
    size: pdfBytes.byteLength,
    text: async () => '%PDF-1.4\nhello',
    arrayBuffer: async () => pdfBytes.buffer,
  });
  assert.equal(att.textContent, undefined);
  assert.equal(att.mimeType, 'application/pdf');
  assert.ok(att.data && att.data.length > 0);
});
