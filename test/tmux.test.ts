import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { test, before, after } from 'node:test';
import * as assert from 'node:assert/strict';
import { Tmux } from '../src/tmux';

// A private tmux server. Never touches the user's default server.
const SOCKET = `tmuxtabs-test-${process.pid}`;
const tmux = new Tmux({ socket: SOCKET });

before(async () => {
  await tmux.run(['new-session', '-d', '-s', 'work']);
  await tmux.run(['new-window', '-t', 'work', '-n', 'second']);
});

after(async () => {
  try {
    await tmux.run(['kill-server']);
  } catch {
    // Server already gone.
  }
});

test('listSessions reports the session', async () => {
  assert.deepEqual(await tmux.listSessions(), ['work']);
});

test('listWindows returns index, id, name and pane count', async () => {
  const windows = await tmux.listWindows('work');
  assert.equal(windows.length, 2);
  assert.equal(windows[0].index, 0);
  assert.match(windows[0].id, /^@\d+$/);
  assert.equal(windows[1].name, 'second');
  assert.equal(windows[1].panes, 1);
});

test('newWindow creates a named window and returns its id', async () => {
  const id = await tmux.newWindow('work', 'third');
  assert.match(id, /^@\d+$/);
  const names = (await tmux.listWindows('work')).map((w) => w.name);
  assert.ok(names.includes('third'));
  await tmux.killWindow(id);
});

test('a view session shows its own window, separate from the group', async () => {
  const windows = await tmux.listWindows('work');
  const target = windows[1];
  await tmux.createView('work', 'view-a', target.id);

  const sessions = await tmux.listSessions();
  assert.ok(sessions.includes('view-a'));

  const current = await tmux.run(['display-message', '-p', '-t', 'view-a', '#{window_name}']);
  assert.equal(current.trim(), 'second');

  // The original session keeps its own current window.
  const original = await tmux.run(['display-message', '-p', '-t', 'work', '#{window_name}']);
  assert.notEqual(original.trim(), '');
  await tmux.killView('view-a');
});

test('cleanupViews removes our unattached views and leaves every other session', async () => {
  const windows = await tmux.listWindows('work');
  await tmux.createView('work', 'tmuxtabs-orphan', windows[0].id);
  // A session the user named with the same prefix must survive.
  await tmux.run(['new-session', '-d', '-s', 'tmuxtabs-mine']);
  await tmux.run(['new-session', '-d', '-s', 'keep-me']);
  await tmux.cleanupViews();
  const sessions = await tmux.listSessions();
  assert.ok(!sessions.includes('tmuxtabs-orphan'));
  assert.ok(sessions.includes('tmuxtabs-mine'));
  assert.ok(sessions.includes('keep-me'));
  await tmux.killView('keep-me');
  await tmux.killView('tmuxtabs-mine');
});

test('killView on a missing session does not throw', async () => {
  await tmux.killView('no-such-view');
});

test('listSessions returns [] when no server is running', async () => {
  const empty = new Tmux({ socket: `tmuxtabs-none-${process.pid}` });
  assert.deepEqual(await empty.listSessions(), []);
});

test('breakPane moves a pane out into its own window', async () => {
  await tmux.run(['new-session', '-d', '-s', 'panes']);
  const [windowId] = (await tmux.listWindows('panes')).map((w) => w.id);
  await tmux.run(['split-window', '-t', windowId]);
  const before = await tmux.listPanes(windowId);
  assert.equal(before.length, 2);
  await tmux.breakPane(before[1]);
  assert.equal((await tmux.listPanes(windowId)).length, 1);
  assert.equal((await tmux.listWindows('panes')).length, 2);
  await tmux.run(['kill-session', '-t', 'panes']);
});

test('killSession ends a session and our views of it, and nothing else', async () => {
  await tmux.run(['new-session', '-d', '-s', 'doomed']);
  await tmux.run(['new-session', '-d', '-s', 'doomed-not']);
  const [w] = await tmux.listWindows('doomed');
  await tmux.createView('doomed', 'tmuxtabs-9-9', w.id);
  assert.ok(!(await tmux.userSessions()).includes('tmuxtabs-9-9'));
  await tmux.killSession('doomed');
  const left = await tmux.listSessions();
  assert.ok(!left.includes('doomed') && !left.includes('tmuxtabs-9-9'), left.join());
  assert.ok(left.includes('doomed-not') && left.includes('work'), left.join());
  await tmux.run(['kill-session', '-t', 'doomed-not']);
});

test('a chosen name sticks, and an empty one goes back to automatic', async () => {
  const [w] = await tmux.listWindows('work');
  await tmux.setName(w.id, '-my\ttab');
  let now = (await tmux.listWindows('work'))[0];
  assert.deepEqual([now.name, now.custom], ['-my tab', '-my tab']);
  await tmux.setName(w.id, '');
  now = (await tmux.listWindows('work'))[0];
  assert.equal(now.custom, '');
});

test('the Claude hook script records and clears a window state', async () => {
  const pane = (await tmux.run(['list-panes', '-t', (await tmux.listWindows('work'))[0].id, '-F', '#{pane_id}\t#{socket_path}'])).split('\n')[0].split('\t');
  const env = { ...process.env, TMUX: `${pane[1]},0,0`, TMUX_PANE: pane[0] };
  const script = path.resolve(__dirname, '../../hooks/claude-state.sh');
  execFileSync(script, ['waiting'], { env });
  assert.equal((await tmux.listWindows('work'))[0].state, 'waiting');
  execFileSync(script, ['clear'], { env });
  assert.equal((await tmux.listWindows('work'))[0].state, '');
});
