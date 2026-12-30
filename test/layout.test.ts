import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { fromRaw, leaves, toEditorLayout, normalize, resolveWindows, parseSaved, WindowRef, isClaude, isShell, toolOf, codexState, uniqueLabel, windowName } from '../src/layout';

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

test('windowName says claude, not claude.exe', () => {
  assert.equal(windowName({ name: 'claude.exe', title: '' }), 'claude');
});

test('windowName uses an Antigravity conversation name only while Antigravity is running', () => {
  const w = { name: 'antigravity', command: 'antigravity', title: 'AG | anti-test' };
  assert.equal(windowName(w), 'anti-test');
  assert.equal(windowName({ ...w, name: 'zsh', command: 'zsh' }), 'zsh');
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
  assert.deepEqual(['claude.exe', 'codex', 'opencode', 'antigravity', 'zsh', 'node'].map(toolOf), ['claude', 'codex', 'opencode', 'antigravity', '', '']);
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
