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

test('listWindows leaves out the title tmux makes up, and keeps one a program set', async () => {
  const [w] = await tmux.listWindows('work');
  const host = (await tmux.run(['display-message', '-p', '#{host}'])).trim();
  const title = async () => (await tmux.listWindows('work'))[0].title;
  await tmux.run(['select-pane', '-t', w.id, '-T', host]);
  assert.equal(await title(), '');
  await tmux.run(['select-pane', '-t', w.id, '-T', 'a, b } c']);
  assert.equal(await title(), 'a, b } c');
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
  await tmux.cleanupViews();
  assert.ok((await tmux.listSessions()).includes('tmuxtabs-orphan'), 'removed a view whose terminal may still be connecting');
  // A session the user named with the same prefix must survive.
  await tmux.run(['new-session', '-d', '-s', 'tmuxtabs-mine']);
  await tmux.run(['new-session', '-d', '-s', 'keep-me']);
  await tmux.cleanupViews(new Set(), 0);
  const sessions = await tmux.listSessions();
  assert.ok(!sessions.includes('tmuxtabs-orphan'));
  assert.ok(sessions.includes('tmuxtabs-mine'));
  assert.ok(sessions.includes('keep-me'));
  await tmux.killView('keep-me');
  await tmux.killView('tmuxtabs-mine');
});

test('a view goes straight back to its window when tmux moves it', async () => {
  const windows = await tmux.listWindows('work');
  await tmux.createView('work', 'tmuxtabs-1-1', windows[1].id);
  await tmux.run(['next-window', '-t', '=tmuxtabs-1-1:']);
  assert.equal((await tmux.currentWindows()).get('tmuxtabs-1-1'), windows[1].id);
  await tmux.killView('tmuxtabs-1-1');
});

test('names are exact: a session or view that only starts the same is left alone', async () => {
  await tmux.run(['new-session', '-d', '-s', 'api-2']);
  await assert.rejects(tmux.listWindows('api'));
  await assert.rejects(tmux.newWindow('api'));
  const [w] = await tmux.listWindows('api-2');
  await assert.rejects(tmux.createView('api', 'tmuxtabs-1-1', w.id));
  assert.ok(!(await tmux.listSessions()).includes('tmuxtabs-1-1'), 'started an empty session');
  await tmux.createView('api-2', 'tmuxtabs-1-10', w.id);
  await tmux.killView('tmuxtabs-1-1');
  assert.ok((await tmux.listSessions()).includes('tmuxtabs-1-10'), 'killed another view');
  await tmux.killSession('api-2');
});

test('a view whose window has gone is not left behind', async () => {
  await assert.rejects(tmux.createView('work', 'tmuxtabs-1-1', '@9999'));
  assert.ok(!(await tmux.listSessions()).includes('tmuxtabs-1-1'));
});

test('newWindow works in a session named with a number', async () => {
  await tmux.run(['new-session', '-d', '-s', '0']);
  await tmux.newWindow('0');
  assert.equal((await tmux.listWindows('0')).length, 2);
  await tmux.killSession('0');
});

test('a session ended while its windows are open here is started again, and a renamed one is followed', async () => {
  await tmux.run(['new-session', '-d', '-s', 'ended']);
  const [w] = await tmux.listWindows('ended');
  await tmux.createView('ended', 'tmuxtabs-1-1', w.id);
  assert.deepEqual(await tmux.keepSession('tmuxtabs-1-1', 'ended'), { name: 'ended', revived: false });
  await tmux.run(['rename-session', '-t', '=ended', 'other']);
  assert.deepEqual(await tmux.keepSession('tmuxtabs-1-1', 'ended'), { name: 'other', revived: false });
  await tmux.run(['kill-session', '-t', '=other']);
  await tmux.cleanupViews(new Set(), 0); // must not stop the window either
  assert.equal((await tmux.listWindows('ended'))[0].id, w.id);
  assert.ok((await tmux.userSessions()).includes('ended'));
  await tmux.killSession('ended');
});

test('window lists are read correctly without a UTF-8 locale', async () => {
  const [w] = await tmux.listWindows('work');
  await tmux.run(['select-pane', '-t', w.id, '-T', '\u2733 title']);
  const { LANG, LC_ALL, LC_CTYPE } = process.env;
  for (const name of ['LANG', 'LC_ALL', 'LC_CTYPE']) {
    delete process.env[name];
  }
  try {
    const [now] = await tmux.listWindows('work');
    assert.deepEqual([now.id, now.title], [w.id, '\u2733 title']);
  } finally {
    for (const [name, value] of Object.entries({ LANG, LC_ALL, LC_CTYPE })) {
      if (value !== undefined) {
        process.env[name] = value;
      }
    }
  }
});

test('newWindow can leave tmux free to rename the window', async () => {
  const id = await tmux.newWindow('work', 'shell', undefined, true);
  assert.equal((await tmux.run(['show-options', '-w', '-v', '-t', id, 'automatic-rename'])).trim(), 'on');
  await tmux.killWindow(id);
});

test('scrolling up does not change a window name, and its folder is listed', async () => {
  const id = await tmux.newWindow('work', undefined, '/');
  await tmux.run(['set-option', '-w', '-t', id, 'automatic-rename', 'on']);
  const now = async () => (await tmux.listWindows('work')).find((x) => x.id === id)!;
  assert.equal((await now()).path, '/');
  await tmux.run(['copy-mode', '-t', id]);
  const raw = async () => (await tmux.run(['display-message', '-p', '-t', id, '#{window_name}'])).trim();
  for (let i = 0; i < 50 && (await raw()) !== '[tmux]'; i++) {
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(await raw(), '[tmux]');
  assert.equal((await now()).name, (await now()).command);
  await tmux.killWindow(id);
});

test('sessions gives the recorded folder and who is showing it', async () => {
  const find = async () => (await tmux.sessions()).find((s) => s.name === 'work')!;
  assert.deepEqual([(await find()).folder, (await find()).viewers], ['', []]);
  await tmux.setFolder('work', '/some where/work');
  const [w] = await tmux.listWindows('work');
  await tmux.createView('work', 'tmuxtabs-1-1', w.id);
  const now = await find();
  assert.equal(now.folder, '/some where/work');
  assert.ok(now.path.startsWith('/'));
  assert.deepEqual(now.viewers, [], 'a view with no terminal is nobody looking');
  assert.ok(!(await tmux.sessions()).some((s) => s.name === 'tmuxtabs-1-1'));
  await tmux.killView('tmuxtabs-1-1');
});

test('installed says whether there is a tmux to run', async () => {
  assert.equal(await tmux.installed(), true);
  assert.equal(await new Tmux({ binary: '/nope/tmux' }).installed(), false);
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

test('paste types into the pane without Enter, even when scrolled back, and leaves no buffer', async () => {
  const id = await tmux.newWindow('work', 'paste');
  await tmux.run(['respawn-pane', '-k', '-t', id, 'cat']);
  await tmux.run(['copy-mode', '-t', id]);
  await tmux.paste(id, '-x /a\\ b.png ');
  let screen = '';
  for (let i = 0; i < 30 && !screen.includes('b.png'); i++) {
    await new Promise((r) => setTimeout(r, 100));
    await tmux.run(['send-keys', '-t', id, '-X', 'cancel']).catch(() => undefined);
    screen = await tmux.run(['capture-pane', '-p', '-t', id]);
  }
  assert.equal(screen.trim(), '-x /a\\ b.png'); // cat would repeat the line had Enter been sent
  assert.equal((await tmux.run(['list-buffers'])).trim(), '');
  await tmux.killWindow(id);
});
