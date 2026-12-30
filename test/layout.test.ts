import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { placeOf, fromRaw, leaves, toEditorLayout, normalize, resolveWindows, parseSaved, WindowRef, isClaude, isShell, toolOf, codexState, uniqueLabel, windowName, prune, stateOf, count, describe, typedName, sessionFor } from '../src/layout';

const w = (id: string, name: string): WindowRef => ({ id, name });

test('fromRaw attaches windows to leaves left to right, depth first', () => {
  // Two columns; the right column is split into two rows.
  const raw = {
    orientation: 0,
    groups: [
      { size: 500 },
      { orientation: 1, size: 300, groups: [{ size: 200 }, { size: 100 }] },
    ],
  };
  const root = fromRaw(raw, [[w('@1', 'editor')], [w('@2', 'server')], [w('@3', 'logs'), w('@4', 'zsh')]]);
  const all = leaves(root);
  assert.equal(all.length, 3);
  assert.deepEqual(all[0].windows, [w('@1', 'editor')]);
  assert.deepEqual(all[2].windows, [w('@3', 'logs'), w('@4', 'zsh')]);
});

test('fromRaw throws when the leaf count and window lists disagree', () => {
  const raw = { orientation: 0, groups: [{ size: 1 }, { size: 1 }] };
  assert.throws(() => fromRaw(raw, [[w('@1', 'a')]]));
});

test('normalize turns pixel sizes into fractions at every level', () => {
  const root = normalize({
    orientation: 0,
    groups: [
      { size: 600, windows: [] },
      { size: 200, orientation: 1, groups: [{ size: 150 }, { size: 50 }] },
    ],
  });
  assert.equal(root.groups![0].size, 0.75);
  assert.equal(root.groups![1].size, 0.25);
  assert.equal(root.groups![1].groups![0].size, 0.75);
  assert.equal(root.groups![1].groups![1].size, 0.25);
});

test('normalize gives an even share when sizes are missing', () => {
  const root = normalize({ orientation: 0, groups: [{}, {}] });
  assert.equal(root.groups![0].size, 0.5);
  assert.equal(root.groups![1].size, 0.5);
});

test('toEditorLayout keeps structure and sizes and drops windows', () => {
  const saved = {
    orientation: 0,
    size: 1,
    groups: [
      { size: 0.7, windows: [w('@1', 'a')] },
      { size: 0.3, windows: [] },
    ],
  };
  assert.deepEqual(toEditorLayout(saved), {
    orientation: 0,
    size: 1,
    groups: [{ size: 0.7 }, { size: 0.3 }],
  });
});

test('resolveWindows prefers id and falls back to name', () => {
  const current = [
    { id: '@9', name: 'editor' },
    { id: '@10', name: 'server' },
  ];
  const ids = (refs: WindowRef[], same?: boolean) => refs.map((r) => resolveWindows(refs, current, same).get(r)?.id);
  assert.deepEqual(ids([w('@10', 'renamed since')]), ['@10']);
  assert.deepEqual(ids([w('@1', 'server'), w('@2', 'gone')]), ['@10', undefined]);
  // The window an id belongs to is not given to an earlier entry with the same name.
  assert.deepEqual(ids([w('@1', 'server'), w('@10', 'server')]), [undefined, '@10']);
});

test('resolveWindows goes by name after a tmux restart, when the same ids mean other windows', () => {
  const saved = [w('@0', 'editor'), w('@3', 'zsh'), w('@1', 'logs'), w('@2', 'zsh')];
  const current = [w('@0', 'logs'), w('@1', 'editor'), w('@2', 'zsh'), w('@3', 'zsh')];
  const found = resolveWindows(saved, current, false);
  assert.deepEqual(saved.map((r) => found.get(r)?.name), ['editor', 'zsh', 'logs', 'zsh']);
  assert.equal(new Set(found.values()).size, 4);
});

test('isShell knows a plain prompt from a running program', () => {
  assert.ok(['zsh', '-zsh', 'bash', 'sh', 'fish'].every(isShell));
  assert.ok(!['claude.exe', 'agy', 'codex', 'ssh', 'node'].some(isShell));
});

test('parseSaved accepts a valid file and rejects anything else', () => {
  const good = JSON.stringify({ version: 1, session: 'myapp', root: { groups: [] }, hidden: [], savedAt: 'x' });
  assert.equal(parseSaved(good)?.session, 'myapp');
  assert.equal(parseSaved('not json'), undefined);
  assert.equal(parseSaved(JSON.stringify({ version: 2, session: 'x', root: {}, hidden: [] })), undefined);
});

test('windowName uses a Claude session name, and the window name otherwise', () => {
  const w = (title: string) => ({ name: 'zsh', title });
  assert.equal(windowName(w('\u2733 testingthis')), 'testingthis');
  assert.equal(windowName(w('\u280b testingthis')), 'testingthis');
  assert.equal(windowName(w('Kotaro')), 'zsh');
  assert.equal(windowName(w('')), 'zsh');
});

test('windowName uses a Codex session name, the same while working, waiting and idle', () => {
  const w = (title: string) => ({ name: 'codex', command: 'codex', title });
  assert.equal(windowName(w('fix the bug | me')), 'fix the bug');
  assert.equal(windowName(w('\u2819 fix the bug | me')), 'fix the bug');
  assert.equal(windowName(w('[ ! ] Action Required | fix the bug | me')), 'fix the bug');
  assert.equal(windowName(w('\u2819 me')), 'codex');
  assert.equal(windowName(w('me')), 'codex');
});

test('windowName says Claude until a Claude session has a name', () => {
  assert.equal(windowName({ name: 'claude.exe', title: '' }), 'Claude');
  assert.equal(windowName({ name: 'claude.exe', title: '\u2733 Claude Code' }), 'Claude');
  assert.equal(windowName({ name: 'claude.exe', title: '\u2819 Claude Code' }), 'Claude');
  assert.equal(windowName({ name: 'claude.exe', title: '\u2733 fix the bug' }), 'fix the bug');
});

test('windowName uses an Antigravity conversation name only while Antigravity is running', () => {
  const w = { name: 'antigravity', command: 'antigravity', title: 'AG | anti-test' };
  assert.equal(windowName(w), 'anti-test');
  assert.equal(windowName({ ...w, name: 'zsh', command: 'zsh' }), 'zsh');
});

test('windowName uses a Copilot session name, and calls Grok by its name', () => {
  const copilot = (title: string) => windowName({ name: 'copilot', command: 'copilot', title });
  assert.equal(copilot('GitHub Copilot'), 'copilot');
  assert.equal(copilot('fix the bug - GitHub Copilot'), 'fix the bug');
  const grok = (title: string) => windowName({ name: 'agent-host-2.0.', command: 'agent-host-2.0.', title });
  assert.equal(grok(''), 'grok');
  assert.equal(grok('grok'), 'grok');
  assert.equal(grok('⠴ - Thinking - grok'), 'grok');
  assert.equal(grok('⠴ - Thinking - fix the bug - grok'), 'fix the bug');
  assert.equal(grok('fix the bug - grok'), 'fix the bug');
  assert.equal(grok('api - fix the bug - grok'), 'api - fix the bug');
});

test('uniqueLabel keeps duplicates looking the same but different', () => {
  const second = uniqueLabel('zsh', new Set(['zsh']));
  assert.equal(second, 'zsh\u200b');
  assert.equal(uniqueLabel('zsh', new Set(), second), second, 'no needless rename');
  assert.equal(uniqueLabel('vim', new Set(), second), 'vim');
});

test('isClaude recognizes Claude Code by its process name', () => {
  assert.ok(isClaude('claude.exe'));
  assert.ok(isClaude('claude'));
  assert.ok(!isClaude('zsh'));
  assert.ok(!isClaude('claude-helper'));
});

test('toolOf recognizes the AI tools by process name, and names OpenCode sessions', () => {
  assert.deepEqual(['claude.exe', 'codex', 'opencode', 'antigravity', 'copilot', 'grok', 'agent-host-2.0.', 'zsh', 'node'].map(toolOf), ['claude', 'codex', 'opencode', 'antigravity', 'copilot', 'grok', 'grok', '', '']);
  assert.equal(windowName({ name: 'opencode', title: 'OC | fix the bug' }), 'fix the bug');
  assert.equal(windowName({ name: 'opencode', title: 'OpenCode' }), 'opencode');
});

test('codexState reads Codex progress from its terminal title', () => {
  assert.equal(codexState('⠙ myproject', ''), 'working');
  assert.equal(codexState('[ ! ] Action Required | myproject', 'working'), 'waiting');
  assert.equal(codexState('[ . ] Action Required | myproject', 'waiting'), 'waiting');
  assert.equal(codexState('Fix the bug | myproject', 'working'), 'done');
  assert.equal(codexState('Fix the bug | myproject', 'done'), 'done');
  assert.equal(codexState('myproject', ''), '');
});

test('prune drops a pane with nothing to show and says where the others went', () => {
  const root = { orientation: 0, groups: [{ size: 0.5 }, { size: 0.2 }, { size: 0.3 }] };
  assert.deepEqual(prune(root, [true, false, true]), {
    root: { orientation: 0, groups: [{ size: 0.5 }, { size: 0.3 }] },
    columns: [1, undefined, 2],
  });
  assert.deepEqual(prune(root, [true, true, true]), { root, columns: [1, 2, 3] });
  assert.deepEqual(prune(root, [false, false, false]).columns, [undefined, undefined, undefined]);
  assert.equal(leaves(prune(root, [false, false, false]).root).length, 1);
});

test('prune keeps rows as rows when only one side of a split is left', () => {
  // A pane on the left, two rows on the right. Without the left one, the rows are the whole layout.
  const root = { orientation: 0, groups: [{ size: 0.5 }, { size: 0.5, groups: [{ size: 0.7 }, { size: 0.3 }] }] };
  const rows = prune(root, [false, true, true]);
  assert.deepEqual(rows.root, { orientation: 1, size: 0.5, groups: [{ size: 0.7 }, { size: 0.3 }] });
  assert.deepEqual(rows.columns, [undefined, 1, 2]);
  // Without one of the rows, the other fills its column.
  assert.deepEqual(prune(root, [true, true, false]).root, { orientation: 0, groups: [{ size: 0.5 }, { size: 0.5 }] });
  // Two columns inside the bottom row, with the top row gone, sit beside the first pane.
  const deep = { orientation: 0, groups: [{ size: 0.5 }, { size: 0.5, groups: [{ size: 0.5 }, { size: 0.5, groups: [{ size: 0.5 }, { size: 0.5 }] }] }] };
  assert.deepEqual(prune(deep, [true, false, true, true]).root, { orientation: 0, groups: [{ size: 0.5 }, { size: 0.25 }, { size: 0.25 }] });
});

test('stateOf reads any tool, and nothing from a plain shell', () => {
  const at = (command: string, state = '', title = '', panes = 1) => stateOf({ command, state, title, panes });
  assert.equal(at('opencode', 'waiting'), 'waiting');
  assert.equal(at('codex', '', '[ ! ] Action Required | fix'), 'waiting');
  assert.equal(at('zsh', 'working'), '');
  assert.equal(at('zsh', 'working', '', 2), 'working');
});

test('describe tells windows of the same name apart, and count has a real plural', () => {
  assert.equal(describe({ name: 'zsh', title: '', index: 3, path: '/Users/me/my-project' }, '/Users/me'), 'zsh \u00b7 3 \u00b7 ~/my-project');
  assert.equal(describe({ name: 'zsh', title: '', index: 0, path: '/Users/me2' }, '/Users/me'), 'zsh \u00b7 0 \u00b7 /Users/me2');
  assert.deepEqual([count(1, 'window'), count(2, 'window')], ['1 window', '2 windows']);
});

test('typedName picks out only a name that someone typed', () => {
  const given = new Set(['zsh\u2063', 'zsh\u2063\u200b']);
  assert.equal(typedName('build', given, 'tmux'), 'build');
  assert.equal(typedName(' zsh 2\u2063', given, 'tmux'), 'zsh 2');
  assert.equal(typedName('zsh\u2063\u200b', given, 'tmux'), undefined);
  assert.equal(typedName('tmux', given, 'tmux'), undefined); // the box was emptied
  assert.equal(typedName('', given, 'tmux'), undefined);
});

test('sessionFor finds a folder its own session, and never another folder of the same name', () => {
  const at = (name: string, folder: string, path = folder) => ({ name, folder, path });
  const find = (folder: string, ...running: ReturnType<typeof at>[]) => {
    const { name, exists } = sessionFor(folder, running);
    return [name, exists];
  };
  assert.deepEqual(find('/work/app'), ['app', false]);
  assert.deepEqual(find('/work/my.app v2'), ['my-app-v2', false]);
  assert.deepEqual(find('/work/app', at('app', '/work/app')), ['app', true]);
  assert.deepEqual(find('/work/app', at('renamed', '/work/app')), ['renamed', true]);
  // Made before folders were recorded, or by hand.
  assert.deepEqual(find('/work/app', at('app', '', '/work/app')), ['app', true]);
  assert.deepEqual(find('/work/app', at('app', '', '/Users/me')), ['app', true]);
  assert.deepEqual(find('/work/app', at('app', '', '')), ['app', true]); // its folder no longer exists
  assert.deepEqual(find('/work/app', at('other', '', '/work/app')), ['app', false]);
  // Another folder has the name.
  assert.deepEqual(find('/work/app', at('app', '/home/app')), ['work-app', false]);
  assert.deepEqual(find('/work/app', at('app', '', '/home/app')), ['work-app', false]);
  assert.deepEqual(find('/work/app', at('app', '/home/app'), at('work-app', '/work/app')), ['work-app', true]);
  assert.deepEqual(find('/x/work/app', at('app', '/home/app'), at('work-app', '/work/app')), ['work-app-2', false]);
  const home = sessionFor('/Users/me', [at('home', '', '/Users/me')], 'home');
  assert.deepEqual([home.name, home.exists], ['home', true]);
});

test('placeOf names the folder, and the project of a git worktree', () => {
  const home = '/Users/me';
  assert.deepEqual(placeOf('/Users/me/code/shop/.claude/worktrees/fix-cart/src', home), { project: 'shop', leaf: 'fix-cart' });
  assert.deepEqual(placeOf('/Users/me/code/shop/.worktrees/fix', home), { project: 'shop', leaf: 'fix' });
  assert.deepEqual(placeOf('/Users/me/code/shop', home), { project: '', leaf: 'shop' });
  assert.deepEqual(placeOf(home, home), { project: '', leaf: '~' });
  assert.deepEqual(placeOf('/', home), { project: '', leaf: '/' });
});
