import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyMentionSelection,
  bucketOfficialSessions,
  computeWordDiffSegments,
  encodeBase64Url,
  expandPastedTextChips,
  extractLastCodeBlock,
  extractMentionQuery,
  extractTrailingSlashQuery,
  formatCompactModelLabel,
  formatPastedChipPlaceholder,
  formatThoughtLevelLabel,
  normalizeServerUrl,
  parseInlineBashCommand,
  parseMarkdownWithCodeBlocks,
  parseMentionQueryWithLineRange,
  parsePairingPayload,
  renderSafeMarkdown,
  reorderCustomSessionIds,
  rewriteDshMemesInMarkdown,
  rewriteLocalMediaInMarkdown,
  setMemeCatalog,
  shouldFoldPastedText,
  slugifyHeadingId,
  spliceDictationAtSelection,
  stripMarkdownToPlainText,
  synthesizeApprovalDiff,
} from '../src/utils.ts';
import { extractMarkdownHeadings } from '../src/parityHelpers.ts';

async function renderStoreDeepLinkState(href: string): Promise<{
  activeSessionId: string | null;
  focusedApprovalId: string | null;
  focusedQuestionId: string | null;
  conn: { serverUrl?: string; token?: string };
  storedConn: { serverUrl?: string; token?: string } | null;
}> {
  const g = globalThis as Record<string, unknown>;
  const prevWindowDescriptor = Object.getOwnPropertyDescriptor(g, 'window');
  const prevLocalStorageDescriptor = Object.getOwnPropertyDescriptor(g, 'localStorage');
  const storage = new Map<string, string>();
  Object.defineProperty(g, 'localStorage', {
    configurable: true,
    writable: true,
    value: {
      getItem: (key: string) => (storage.has(key) ? storage.get(key)! : null),
      setItem: (key: string, value: string) => storage.set(key, String(value)),
      removeItem: (key: string) => storage.delete(key),
    },
  });
  g.window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    location: { href, origin: 'https://host.example' },
    history: { replaceState() {} },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    addEventListener() {},
    removeEventListener() {},
  };
  try {
    const React = await import('react');
    const { renderToStaticMarkup } = await import('react-dom/server');
    const { AppStoreProvider, useAppStore } = await import('../src/store.tsx');
    function Probe() {
      const store = useAppStore();
      return React.createElement(
        'pre',
        null,
        JSON.stringify({
          activeSessionId: store.activeSessionId,
          focusedApprovalId: store.focusedApprovalId,
          focusedQuestionId: store.focusedQuestionId,
          conn: store.conn,
        }),
      );
    }
    const html = renderToStaticMarkup(React.createElement(AppStoreProvider, null, React.createElement(Probe)));
    const serialized = html
      .replace(/^<pre>/, '')
      .replace(/<\/pre>$/, '')
      .replace(/&quot;/g, '"')
      .replace(/&#x27;|&#39;/g, "'")
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&');
    const parsed = JSON.parse(serialized) as {
      activeSessionId: string | null;
      focusedApprovalId: string | null;
      focusedQuestionId: string | null;
      conn: { serverUrl?: string; token?: string };
    };
    const rawConn = storage.get('dsh_mobile_conn_v1');
    return {
      ...parsed,
      storedConn: rawConn ? (JSON.parse(rawConn) as { serverUrl?: string; token?: string }) : null,
    };
  } finally {
    if (prevWindowDescriptor) Object.defineProperty(g, 'window', prevWindowDescriptor);
    else delete g.window;
    if (prevLocalStorageDescriptor) Object.defineProperty(g, 'localStorage', prevLocalStorageDescriptor);
    else delete g.localStorage;
  }
}

test('parsePairingPayload supports https #pair, dshmobile:// and legacy agymobile:// deep links, JSON, and ?token', () => {
  const b64 = encodeBase64Url(JSON.stringify({ url: 'https://demo.ts.net', token: 'tok-123' }));

  assert.deepEqual(parsePairingPayload(`https://demo.ts.net/#pair=${b64}`), {
    url: 'https://demo.ts.net',
    token: 'tok-123',
  });

  assert.deepEqual(parsePairingPayload(`dshmobile://pair?pair=${b64}`), {
    url: 'https://demo.ts.net',
    token: 'tok-123',
  });

  assert.deepEqual(parsePairingPayload('dshmobile://pair?url=https%3A%2F%2Fdemo.ts.net&token=abc'), {
    url: 'https://demo.ts.net',
    token: 'abc',
  });

  assert.deepEqual(parsePairingPayload(`agymobile://pair?pair=${b64}`), {
    url: 'https://demo.ts.net',
    token: 'tok-123',
  });

  assert.deepEqual(parsePairingPayload('agymobile://pair?url=https%3A%2F%2Fdemo.ts.net&token=abc'), {
    url: 'https://demo.ts.net',
    token: 'abc',
  });

  assert.deepEqual(parsePairingPayload('{"url":"demo.ts.net:8443","token":"xyz"}'), {
    url: 'https://demo.ts.net:8443',
    token: 'xyz',
  });

  assert.equal(normalizeServerUrl('http://192.168.1.5:47900/'), 'http://192.168.1.5:47900');
});

test('dshmobile:// pairing and session deep links work alongside legacy agymobile://', async () => {
  const dshPair = await renderStoreDeepLinkState('dshmobile://pair?url=https%3A%2F%2Fsrv.example&token=tok-dsh');
  assert.deepEqual(dshPair.conn, { serverUrl: 'https://srv.example', token: 'tok-dsh' });
  assert.deepEqual(dshPair.storedConn, { serverUrl: 'https://srv.example', token: 'tok-dsh' });

  const legacyPair = await renderStoreDeepLinkState(
    'agymobile://pair?url=https%3A%2F%2Fsrv-legacy.example&token=tok-legacy',
  );
  assert.deepEqual(legacyPair.conn, { serverUrl: 'https://srv-legacy.example', token: 'tok-legacy' });
  assert.deepEqual(legacyPair.storedConn, { serverUrl: 'https://srv-legacy.example', token: 'tok-legacy' });

  const dshSession = await renderStoreDeepLinkState(
    'dshmobile://session/conv-dsh-1?approval=approval-1&question=question-1',
  );
  assert.equal(dshSession.activeSessionId, 'conv-dsh-1');
  assert.equal(dshSession.focusedApprovalId, 'approval-1');
  assert.equal(dshSession.focusedQuestionId, 'question-1');

  const legacySession = await renderStoreDeepLinkState(
    'agymobile://session/conv-legacy-1?approval=approval-2&question=question-2',
  );
  assert.equal(legacySession.activeSessionId, 'conv-legacy-1');
  assert.equal(legacySession.focusedApprovalId, 'approval-2');
  assert.equal(legacySession.focusedQuestionId, 'question-2');
});

test('rewriteLocalMediaInMarkdown rewrites both HTML img and Markdown image file:// URLs', () => {
  const md = 'Look: ![pic](file:///tmp/a.png) and <img src="file:///Users/me/b.png" />';
  const out = rewriteLocalMediaInMarkdown(md, 'mac-local', 'https://srv.ts.net', 'tok1');
  assert.ok(out.includes('https://srv.ts.net/api/media?hostId=mac-local&path=%2Ftmp%2Fa.png&token=tok1'));
  assert.ok(out.includes('https://srv.ts.net/api/media?hostId=mac-local&path=%2FUsers%2Fme%2Fb.png&token=tok1'));
});

test('formatCompactModelLabel abbreviates models cleanly', () => {
  assert.equal(formatCompactModelLabel('gemini-4-neon-high'), 'Neon-H');
  assert.equal(formatCompactModelLabel('claude-3.7-sonnet'), 'Sonnet');
  assert.equal(formatCompactModelLabel('default'), 'Model');
});

test('bucketOfficialSessions partitions sessions into Pinned, Unread, and Idle without duplicates', () => {
  const sample = [
    { id: 's1', hostId: 'h1', title: 'Pinned & Unread', pinned: true, unread: true, starred: false, archived: false, updatedAt: '2026-12-05T10:00:00Z' },
    { id: 's2', hostId: 'h1', title: 'Unread Chat', pinned: false, unread: true, starred: true, archived: false, updatedAt: '2026-12-05T09:00:00Z' },
    { id: 's3', hostId: 'h2', title: 'Idle Chat', pinned: false, unread: false, starred: false, archived: false, updatedAt: '2026-12-05T08:00:00Z', groupId: 'agy' },
    { id: 's4', hostId: 'h1', title: 'Archived Old', pinned: true, unread: false, starred: false, archived: true, updatedAt: '2026-12-05T07:00:00Z' },
  ];

  const all = bucketOfficialSessions(sample, { filter: 'all', hostId: 'all', query: '' });
  assert.deepEqual(all.pinned.map((s) => s.id), ['s1']);
  assert.deepEqual(all.unread.map((s) => s.id), ['s2']);
  assert.deepEqual(all.idle.map((s) => s.id), ['s3']);

  const starred = bucketOfficialSessions(sample, { filter: 'starred', hostId: 'all', query: '' });
  assert.deepEqual([...starred.pinned, ...starred.unread, ...starred.idle].map((s) => s.id), ['s2']);

  const archived = bucketOfficialSessions(sample, { filter: 'archived', hostId: 'all', query: '' });
  assert.deepEqual([...archived.pinned, ...archived.unread, ...archived.idle].map((s) => s.id), ['s4']);

  const byGroup = bucketOfficialSessions(sample, { filter: 'all', hostId: 'all', groupId: 'agy', query: '' });
  assert.deepEqual(byGroup.idle.map((s) => s.id), ['s3']);
});

test('extractMentionQuery and applyMentionSelection handle @files and @conversations while ignoring emails', () => {
  // Email address must NOT trigger @ mention
  assert.equal(extractMentionQuery('email me at user@example.com', 24), null);

  // @ at start or after whitespace triggers mention query
  const q1 = extractMentionQuery('check @src/Chat', 15);
  assert.deepEqual(q1, { query: 'src/Chat', start: 6, end: 15 });

  const appliedFile = applyMentionSelection('check @src/Chat please', q1!, {
    kind: 'file',
    label: 'ChatScreen.tsx',
    value: 'src/components/ChatScreen.tsx',
  });
  assert.equal(appliedFile.text, 'check @src/components/ChatScreen.tsx  please');

  const q2 = extractMentionQuery('@dev', 4);
  const appliedConv = applyMentionSelection('@dev', q2!, {
    kind: 'conversation',
    label: 'ENDLINK Mobile',
    value: 'ENDLINK Mobile',
  });
  assert.equal(appliedConv.text, '@[conversation:"ENDLINK Mobile"] ');
});

test('formatThoughtLevelLabel formats reasoning effort tiers cleanly', () => {
  assert.equal(formatThoughtLevelLabel('low'), 'Low');
  assert.equal(formatThoughtLevelLabel('medium'), 'Medium');
  assert.equal(formatThoughtLevelLabel('high'), 'High');
  assert.equal(formatThoughtLevelLabel('xhigh'), 'Extra');
  assert.equal(formatThoughtLevelLabel('max'), 'Max');
});

test('rewriteLocalMediaInMarkdown rewrites bare /abs/path.png images without touching /api/media', () => {
  const md = [
    '![shot](/Users/raphael/screen.png)',
    '<img src="/tmp/chart.webp" alt="chart" />',
    '![already](/api/media?hostId=mac-local&path=%2Ftmp%2Fx.png)',
  ].join('\n');
  const out = rewriteLocalMediaInMarkdown(md, 'mac-local', 'https://srv.ts.net', 'tok2');
  assert.ok(out.includes('https://srv.ts.net/api/media?hostId=mac-local&path=%2FUsers%2Fraphael%2Fscreen.png&token=tok2'));
  assert.ok(out.includes('https://srv.ts.net/api/media?hostId=mac-local&path=%2Ftmp%2Fchart.webp&token=tok2'));
  assert.ok(out.includes('![already](/api/media?hostId=mac-local&path=%2Ftmp%2Fx.png)'));
});

test('renderSafeMarkdown renders KaTeX math while protecting $VAR, http://$host:$port, and currency', () => {
  const html = renderSafeMarkdown(
    [
      'Shell vars: $HOME/foo/$USER and http://$host:$port/health and $10 - $20.',
      'Check $VAR before computing $x_1 + y_2 = z^2$ inline.',
      '$$\\int_0^1 x^2 dx = \\frac{1}{3} \\label{eq:area}$$',
    ].join('\n\n'),
  );
  assert.ok(html.includes('$HOME/foo/$USER'));
  assert.ok(html.includes('$host:$port/health'));
  assert.ok(html.includes('$10 - $20'));
  assert.ok(html.includes('Check $VAR before computing'));
  assert.ok(html.includes('agy-math-inline'));
  assert.ok(html.includes('agy-math-block'));
  assert.ok(html.includes('katex'));
  assert.ok(html.includes('eq:area'));
});

test('renderSafeMarkdown supports GFM alerts, scrollable tables, heading slug IDs, and custom DSH URI schemes', () => {
  const md = [
    '## Overview Architecture',
    '',
    '> [!WARNING]',
    '> Sandbox mode restricts host network writes.',
    '',
    '| Col A | Col B |',
    '| --- | --- |',
    '| [code](file:///repo/src/app.ts#L10-L20) | [chat](conversation://conv-123) |',
    '',
    '[panel](sidecar://git-ui/status) and [skill](customization://skills/tdd) and [jump](#overview-architecture) and [app](dshmobile://session/conv-123?approval=approval-1&question=question-1) and [bad](javascript:alert(1))',
  ].join('\n');

  const html = renderSafeMarkdown(md);
  assert.ok(html.includes('id="overview-architecture"'));
  assert.ok(html.includes('data-alert="WARNING"'));
  assert.ok(html.includes('Sandbox mode restricts host network writes.'));
  assert.ok(html.includes('class="agy-table-scroll"'));
  assert.ok(html.includes('href="file:///repo/src/app.ts#L10-L20"'));
  assert.ok(html.includes('href="conversation://conv-123"'));
  assert.ok(html.includes('href="sidecar://git-ui/status"'));
  assert.ok(html.includes('href="customization://skills/tdd"'));
  assert.ok(html.includes('href="#overview-architecture"'));
  assert.ok(html.includes('href="dshmobile://session/conv-123'));
  assert.ok(!html.includes('javascript:alert'));
});

test('rewriteDshMemesInMarkdown and renderSafeMarkdown render matched and fallback memes without touching code blocks', () => {
  setMemeCatalog([
    {
      path: 'memes/hajimi-happy.png',
      caption: '哈吉米开心',
      keywords: '哈吉米 开心',
      tag: 'happy',
    },
  ]);

  try {
    const md = [
      'Prose [表情: 哈吉米开心] and unknown [表情: 不存在的表情].',
      '',
      '```md',
      '[表情: 哈吉米开心]',
      '```',
      '',
      'Inline `[表情: 哈吉米开心]` stays literal.',
    ].join('\n');

    const rewritten = rewriteDshMemesInMarkdown(md, 'https://srv.ts.net');
    assert.ok(
      rewritten.includes(
        '<img class="dsh-meme" src="https://srv.ts.net/dsh-memes/memes/hajimi-happy.png" alt="哈吉米开心"',
      ),
      'matched meme must render as dsh-meme img with server-relative URL resolved',
    );
    assert.ok(
      rewritten.includes(
        '<span class="dsh-meme-fallback" title="不存在的表情" data-dsh-meme-fallback="不存在的表情">🐾 不存在的表情</span>',
      ),
      'unmatched meme must degrade to a dsh-meme-fallback pill',
    );
    assert.ok(
      rewritten.includes('```md\n[表情: 哈吉米开心]\n```'),
      'fenced code blocks must never be rewritten',
    );
    assert.ok(
      rewritten.includes('Inline `[表情: 哈吉米开心]` stays literal.'),
      'inline code spans must never be rewritten',
    );
    assert.equal(
      rewritten.split('[表情:').length - 1,
      2,
      'only the two code-block occurrences should keep raw [表情: syntax',
    );

    const html = renderSafeMarkdown(md);
    assert.equal(
      (html.match(/<img class="dsh-meme"/g) || []).length,
      1,
      'only the prose meme should become a dsh-meme img',
    );
    assert.ok(html.includes('<pre><code class="language-md">[表情: 哈吉米开心]'));
    assert.ok(html.includes('<code class="code-nowrap">[表情: 哈吉米开心]</code>'));
    assert.ok(html.includes('class="dsh-meme-fallback"'));
    assert.ok(html.includes('🐾 不存在的表情'));
  } finally {
    setMemeCatalog([]);
  }
});

test('slugifyHeadingId and extractMarkdownHeadings produce identical anchor IDs for punctuation, underscores, and duplicates', () => {
  const md = ['## A & B', '## foo_bar', '## Intro', '## Intro'].join('\n');
  const headings = extractMarkdownHeadings(md);
  const html = renderSafeMarkdown(md);
  const renderedIds = [...html.matchAll(/<h[1-6][^>]*\bid="([^"]+)"/g)].map((m) => m[1]);

  assert.equal(slugifyHeadingId('A & B'), 'a-b');
  assert.equal(slugifyHeadingId('foo_bar'), 'foo_bar');
  assert.equal(slugifyHeadingId('Intro'), 'intro');

  const expectedIds = ['a-b', 'foo_bar', 'intro', 'intro-1'];
  assert.deepEqual(headings.map((h) => h.slug), expectedIds);
  assert.deepEqual(renderedIds, expectedIds);
  assert.deepEqual(headings.map((h) => h.slug), renderedIds);
});

test('parseMarkdownWithCodeBlocks extracts mermaid, 4-backtick carousel slides with nested code, agent-embed, and plugin-card', () => {
  const md = [
    'Intro text',
    '```mermaid',
    'flowchart LR',
    '  A --> B',
    '```',
    '````carousel',
    'Slide One',
    '```ts',
    'const x = "<!-- slide --> inside code fence";',
    '```',
    '<!-- slide -->',
    'Slide Two',
    '````',
    '<plugin-card catalog-id="antigravity-plugins-official/plugin/gdocs"></plugin-card>',
    '<agent-embed src="https://example.com/widget" height="320"></agent-embed>',
  ].join('\n');

  const segs = parseMarkdownWithCodeBlocks(md, 'h1', 'https://srv.ts.net', 'tok');
  const mermaidSeg = segs.find((s) => s.type === 'mermaid');
  assert.ok(mermaidSeg);
  assert.ok(mermaidSeg.content.includes('A --> B'));

  const carouselSeg = segs.find((s) => s.type === 'carousel');
  assert.ok(carouselSeg);
  assert.equal(carouselSeg.slides?.length, 2);
  assert.ok(carouselSeg.slides?.[0].includes('<!-- slide --> inside code fence'));
  assert.equal(carouselSeg.slides?.[1], 'Slide Two');

  const pluginSeg = segs.find((s) => s.type === 'plugin-card');
  assert.ok(pluginSeg);
  assert.equal(pluginSeg.catalogId, 'antigravity-plugins-official/plugin/gdocs');

  const embedSeg = segs.find((s) => s.type === 'agent-embed');
  assert.ok(embedSeg);
  assert.equal(embedSeg.embedSrc, 'https://example.com/widget');
  assert.equal(embedSeg.attrs?.height, '320');
});

test('extended @mentions support #L10-20 line ranges, raw conversation UUIDs, agents, rules, mcp, diff, terminal, and url', () => {
  const parsedRange = parseMentionQueryWithLineRange('src/App.tsx#L10-20');
  assert.deepEqual(parsedRange, {
    cleanQuery: 'src/App.tsx',
    lineSuffix: '#L10-20',
    startLine: 10,
    endLine: 20,
  });

  const mFile = extractMentionQuery('inspect @src/App#L10-20', 23)!;
  assert.equal(
    applyMentionSelection('inspect @src/App#L10-20', mFile, {
      kind: 'file',
      label: 'App.tsx',
      value: 'src/App.tsx',
    }).text,
    'inspect @src/App.tsx#L10-20 ',
  );

  const mConv = extractMentionQuery('see @85f1', 9)!;
  assert.equal(
    applyMentionSelection('see @85f1', mConv, {
      kind: 'conversation',
      label: 'Parity Chat',
      value: '85f1859c-91c8-4a41-b667-f033c1d2b90c',
    }).text,
    'see @conversation:85f1859c-91c8-4a41-b667-f033c1d2b90c ',
  );

  const mAgent = extractMentionQuery('@rev', 4)!;
  assert.equal(
    applyMentionSelection('@rev', mAgent, { kind: 'agent', label: 'reviewer', value: 'reviewer' }).text,
    '@agent:reviewer ',
  );
  assert.equal(
    applyMentionSelection('@rev', mAgent, { kind: 'rule', label: 'clean-ops', value: 'clean-ops' }).text,
    '@rule:clean-ops ',
  );
  assert.equal(
    applyMentionSelection('@rev', mAgent, { kind: 'mcp', label: 'github', value: 'github' }).text,
    '@mcp:github ',
  );
  assert.equal(
    applyMentionSelection('@rev', mAgent, { kind: 'diff', label: 'Working Tree Diff', value: 'working-tree' }).text,
    '@diff ',
  );
  assert.equal(
    applyMentionSelection('@rev', mAgent, { kind: 'terminal', label: 'zsh', value: 'term-1' }).text,
    '@terminal:term-1 ',
  );
  assert.equal(
    applyMentionSelection('@rev', mAgent, { kind: 'url', label: 'Docs', value: 'https://docs.example.com' }).text,
    '@url:https://docs.example.com ',
  );
});

test('stacked slash completion, !<cmd> bash mode, dictation CJK caret splice, and pasted text chip folding', () => {
  const slash = extractTrailingSlashQuery('/plan /gr', 9);
  assert.deepEqual(slash, {
    query: '/gr',
    start: 6,
    end: 9,
    stackedCommands: ['/plan'],
  });
  assert.equal(extractTrailingSlashQuery('/plan hello /gr', 15), null);
  assert.equal(parseInlineBashCommand('! git status -sb'), 'git status -sb');
  assert.equal(parseInlineBashCommand('normal message'), null);

  // CJK splice: no spurious spaces between Chinese characters
  const cjk = spliceDictationAtSelection('请帮我修改代码', 3, 3, '立即');
  assert.equal(cjk.text, '请帮我立即修改代码');
  assert.equal(cjk.cursor, 5);

  // English splice: inserts word boundary spaces automatically
  const en = spliceDictationAtSelection('fix bug', 3, 3, 'this');
  assert.equal(en.text, 'fix this bug');

  // Pasted chip folding & expansion
  const bigPaste = Array.from({ length: 18 }, (_, i) => `line ${i + 1}`).join('\n');
  assert.equal(shouldFoldPastedText(bigPaste), true);
  assert.equal(shouldFoldPastedText('short text'), false);
  const chip = { id: 'p1', index: 1, lineCount: 18, charCount: bigPaste.length, text: bigPaste };
  const placeholder = formatPastedChipPlaceholder(chip);
  assert.equal(placeholder, '[Pasted text #1 +18 lines]');
  assert.equal(expandPastedTextChips(`Review:\n${placeholder}`, [chip]), `Review:\n${bigPaste}`);
});

test('bucketOfficialSessions hides child subagents, deduplicates Battle arms, supports active/pinned filters, and reorders custom IDs', () => {
  const sample = [
    {
      id: 'parent-1',
      rawId: 'p1',
      hostId: 'h1',
      title: 'Coordinator',
      status: 'running',
      pinned: true,
      updatedAt: '2026-12-07T10:00:00Z',
    },
    {
      id: 'child-1',
      rawId: 'c1',
      hostId: 'h1',
      title: 'Subagent Worker',
      parentConversationId: 'p1',
      status: 'running',
      updatedAt: '2026-12-07T10:01:00Z',
    },
    {
      id: 'battle-a',
      rawId: 'ba',
      hostId: 'h1',
      title: 'Battle Prompt',
      battleId: 'bat-1',
      battleArms: ['ba', 'bb'],
      winningConversationId: 'bb',
      updatedAt: '2026-12-07T09:50:00Z',
    },
    {
      id: 'battle-b',
      rawId: 'bb',
      hostId: 'h1',
      title: 'Battle Prompt (Winner)',
      battleId: 'bat-1',
      battleArms: ['ba', 'bb'],
      winningConversationId: 'bb',
      updatedAt: '2026-12-07T09:55:00Z',
    },
  ];

  const defaultView = bucketOfficialSessions(sample, { filter: 'all' });
  const visibleIds = [...defaultView.pinned, ...defaultView.unread, ...defaultView.idle].map((s) => s.id);
  assert.deepEqual(visibleIds, ['parent-1', 'battle-b']);

  const withChildren = bucketOfficialSessions(sample, { filter: 'active', includeChildren: true });
  assert.deepEqual(
    [...withChildren.pinned, ...withChildren.unread, ...withChildren.idle].map((s) => s.id),
    ['parent-1', 'child-1'],
  );

  const pinnedOnly = bucketOfficialSessions(sample, { filter: 'pinned' });
  assert.deepEqual(pinnedOnly.pinned.map((s) => s.id), ['parent-1']);

  assert.deepEqual(reorderCustomSessionIds(['a', 'b', 'c'], ['a', 'b', 'c'], 'c', 'a'), ['c', 'a', 'b']);
});

test('computeWordDiffSegments, synthesizeApprovalDiff, stripMarkdownToPlainText, and extractLastCodeBlock', () => {
  const { oldSegs, newSegs } = computeWordDiffSegments('const count = 1;', 'const count = 2;');
  assert.ok(oldSegs.some((s) => s.type === 'del' && s.text.includes('1')));
  assert.ok(newSegs.some((s) => s.type === 'add' && s.text.includes('2')));

  const diff = synthesizeApprovalDiff({
    Path: 'src/demo.ts',
    Target: 'const a = 1;',
    Replacement: 'const a = 2;',
  });
  assert.ok(diff?.includes('--- a/src/demo.ts'));
  assert.ok(diff?.includes('-const a = 1;'));
  assert.ok(diff?.includes('+const a = 2;'));

  assert.equal(stripMarkdownToPlainText('## Title\n**Bold** and [link](https://x.y)'), 'Title\nBold and link');
  assert.equal(extractLastCodeBlock('```js\n1\n```\ntext\n```ts\nconst ok = true;\n```'), 'const ok = true;');
});
