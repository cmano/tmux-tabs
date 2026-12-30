import { windowName } from '../src/layout';
import * as assert from 'assert';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Tmux } from '../src/tmux';

const SESSION = 'vstest';
const STATE_DIR = process.env.TMUXTABS_STATE_DIR || '';
const tmux = new Tmux({ socket: process.env.TMUXTABS_SOCKET || '' });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Polls until the condition holds or the time runs out. */
async function until(cond: () => boolean, ms = 8000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) {
      return true;
    }
    await sleep(200);
  }
  return cond();
}

/** Terminal names. Every terminal in the test window is one the extension created. */
const plain = (name: string) => name.replace(/[\u200b\u2063]/g, '');

function tabs(): string[] {
  return vscode.window.terminals.map((t) => plain(t.name));
}

function savedHidden(): string[] {
  const file = path.join(STATE_DIR, `${SESSION}.json`);
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  return (saved.hidden as { name: string }[]).map((h) => h.name);
}

suite('tmuxtabs in VS Code', function () {
  this.timeout(60000);

  suiteSetup(async () => {
    await tmux.run(['kill-server']).catch(() => undefined);
    // Plain sh windows: the user's own shell startup is slow and variable, and can set titles.
    await tmux.run(['new-session', '-d', '-s', SESSION, '-n', 'editor', '/bin/sh']);
    await tmux.run(['set-option', '-g', 'default-command', '/bin/sh']);
    await tmux.newWindow(SESSION, 'server');
    await tmux.newWindow(SESSION, 'logs');
  });

  suiteTeardown(async () => {
    for (const t of vscode.window.terminals) {
      t.dispose();
    }
    await sleep(500);
    await tmux.run(['kill-server']).catch(() => undefined);
  });

  test('the extension registers its commands', async () => {
    await vscode.extensions.getExtension('local.tmux-tabs')?.activate();
    const all = await vscode.commands.getCommands(true);
    for (const id of ['tmuxtabs.attach', 'tmuxtabs.newWindow', 'tmuxtabs.showHidden', 'tmuxtabs.killWindow', 'tmuxtabs.detachAll', 'tmuxtabs.splitPanes', 'tmuxtabs.newSession', 'tmuxtabs.showWindow', 'tmuxtabs.tabRename']) {
      assert.ok(all.includes(id), `missing command ${id}`);
    }
  });

  test('attach opens one tab per tmux window', async () => {
    await vscode.commands.executeCommand('tmuxtabs.attach', SESSION);
    assert.ok(await until(() => tabs().length === 3), `expected 3 tabs, got ${JSON.stringify(tabs())}`);
    assert.deepEqual(tabs().sort(), ['editor', 'logs', 'server']);
  });

  test('closing a tab detaches and keeps the tmux window running', async () => {
    const server = vscode.window.terminals.find((t) => plain(t.name) === 'server');
    assert.ok(server, 'no server tab');
    server.dispose();
    await sleep(3500); // hide delay plus one sync pass

    const windows = (await tmux.listWindows(SESSION)).map((w) => w.name);
    assert.ok(windows.includes('server'), 'the server window was killed');
    assert.ok(savedHidden().includes('server'), 'closed window is not in the hidden list');
    assert.ok(!tabs().includes('server'), 'server tab is still open');
  });

  test('no view sessions are left behind after a tab closes', async () => {
    const views = (await tmux.listSessions()).filter((s) => s !== SESSION);
    assert.equal(views.length, tabs().length, `views ${JSON.stringify(views)} for tabs ${JSON.stringify(tabs())}`);
  });

  test('a Claude session name renames a background tab without moving focus', async () => {
    const editor = vscode.window.terminals.find((t) => plain(t.name) === 'editor');
    const logs = vscode.window.terminals.find((t) => plain(t.name) === 'logs');
    assert.ok(editor && logs, `tabs: ${JSON.stringify(tabs())}`);
    logs.show(false);
    await sleep(500);
    await tmux.run(['select-pane', '-t', `${SESSION}:editor`, '-T', '\u2733 renamed']);
    assert.ok(await until(() => plain(editor.name) === 'renamed', 20000), `tab not renamed: ${JSON.stringify(tabs())}`);
    await sleep(500);
    assert.equal(vscode.window.tabGroups.activeTabGroup.activeTab?.label.replace(/\u2063/g, ''), 'logs', 'the front tab changed');
    assert.ok(tabs().includes('logs'), 'the wrong terminal was renamed');
  });

  test('a tab moved to another window with tmux keys is put back', async () => {
    const views = async () =>
      (await tmux.run(['list-sessions', '-F', '#{session_name} #{window_id} #{session_group}']))
        .split('\n')
        .map((l) => l.split(' '))
        .filter(([name, , group]) => group === SESSION && name !== SESSION);
    const shown = async () => (await views()).map(([, id]) => id).sort();
    const before = await shown();
    assert.equal(new Set(before).size, before.length, `views: ${before}`);
    const [view, own] = (await views())[0];
    await tmux.run(['select-window', '-t', `${view}:${before.find((id) => id !== own)}`]);
    for (let i = 0; i < 40 && String(await shown()) !== String(before); i++) {
      await sleep(200);
    }
    assert.deepEqual(await shown(), before);
  });

  test('a window killed outside VS Code loses its tab', async () => {
    await tmux.run(['kill-window', '-t', `${SESSION}:logs`]);
    assert.ok(await until(() => !tabs().includes('logs')), 'logs tab did not go away');
  });

  test('a window created outside VS Code gets a tab', async () => {
    await tmux.newWindow(SESSION, 'fromshell');
    assert.ok(await until(() => tabs().some((n) => n.startsWith('fromshell'))), `no tab for fromshell: ${JSON.stringify(tabs())}`);
    assert.ok(!tabs().some((n) => n.startsWith('server')), 'a hidden window came back on its own');
  });

  test('two windows with the same name each get a tab with that name', async () => {
    await tmux.newWindow(SESSION, 'twin');
    await tmux.newWindow(SESSION, 'twin');
    const twins = () => vscode.window.terminals.map((t) => t.name).filter((n) => plain(n) === 'twin');
    assert.ok(await until(() => twins().length === 2), `tabs: ${JSON.stringify(tabs())}`);
    assert.equal(new Set(twins()).size, 2, 'VS Code dropped the invisible character');
    const labels = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs.map((t) => t.label));
    const settled = await until(() => new Set(labels().filter((l) => l.startsWith('twin'))).size === 2, 10000);
    assert.ok(settled, `tab labels never settled: ${JSON.stringify(labels())}`);
  });

  test('a tab is replaced in place when Claude starts in its window', async () => {
    const fake = path.join(STATE_DIR, 'claude');
    fs.copyFileSync('/bin/sleep', fake);
    fs.chmodSync(fake, 0o755);
    execFileSync('codesign', ['-f', '-s', '-', fake], { stdio: 'ignore' }); // macOS kills an unsigned copy
    const group = () => vscode.window.tabGroups.all.find((g) => g.tabs.some((t) => plain(t.label) === 'editor' || plain(t.label) === 'renamed'))!;
    const before = group().tabs.map((t) => plain(t.label));
    const old = vscode.window.terminals.find((t) => plain(t.name) === 'renamed');
    assert.ok(old, `tabs: ${JSON.stringify(tabs())}`);
    await tmux.run(['respawn-pane', '-k', '-t', `${SESSION}:editor`, fake, '600']);
    await tmux.run(['select-pane', '-t', `${SESSION}:editor`, '-T', '\u2733 renamed']);
    assert.ok(
      await until(() => vscode.window.terminals.some((t) => plain(t.name) === 'renamed' && t !== old) && tabs().filter((n) => n === 'renamed').length === 1, 10000),
      `not replaced: ${JSON.stringify(tabs())}`
    );
    await sleep(1500);
    assert.deepEqual(group().tabs.map((t) => plain(t.label)), before, 'tab moved');
    assert.ok((await tmux.listWindows(SESSION)).some((w) => w.name === 'editor'), 'window was killed');
    assert.ok(!savedHidden().includes('editor'), 'replaced window was counted as hidden');
  });

  test('the new-tab command opens one tab and makes it current', async () => {
    const before = tabs().length;
    await vscode.commands.executeCommand('tmuxtabs.newWindow');
    await sleep(5000);
    const newest = (await tmux.listWindows(SESSION)).pop()!;
    const cwd = (await tmux.run(['display', '-p', '-t', newest.id, '#{pane_current_path}'])).trim();
    assert.equal(cwd, fs.realpathSync(vscode.workspace.workspaceFolders![0].uri.fsPath), 'new tab is not in the workspace folder'); // long enough for the sync pass to open a duplicate or move the focus
    assert.equal(tabs().length, before + 1, `tabs: ${JSON.stringify(tabs())}`);
    const current = vscode.window.tabGroups.activeTabGroup.activeTab?.label;
    assert.equal(vscode.window.activeTerminal?.name, current);
    assert.equal(current, vscode.window.terminals[vscode.window.terminals.length - 1].name);
    assert.notEqual(current, 'tmux');
  });

  test('attaching again brings every window back, including closed tabs, and only once', async () => {
    const windows = (await tmux.listWindows(SESSION)).length;
    await vscode.commands.executeCommand('tmuxtabs.detachAll');
    assert.ok(await until(() => tabs().length === 0), `tabs left: ${JSON.stringify(tabs())}`);
    await vscode.commands.executeCommand('tmuxtabs.attach', SESSION);
    assert.ok(await until(() => tabs().length === windows), `tabs: ${JSON.stringify(tabs())}`);
    await vscode.commands.executeCommand('tmuxtabs.attach', SESSION);
    await sleep(3000);
    const now = (await tmux.listWindows(SESSION)).map((w) => `${w.id}:${w.name}`);
    assert.equal(tabs().length, now.length, `attaching twice: ${JSON.stringify(tabs())} windows before=${windows} now=${JSON.stringify(now)}`);
  });

  test('a new session is named after the folder and attached', async () => {
    await vscode.commands.executeCommand('tmuxtabs.newSession');
    const folder = vscode.workspace.workspaceFolders![0].uri.fsPath;
    const name = path.basename(folder).replace(/[.:\s]+/g, '-');
    assert.ok((await tmux.listSessions()).includes(name), `no session ${name}`);
    assert.ok(await until(() => tabs().length === 1), `tabs: ${JSON.stringify(tabs())}`);
  });

  test('right-click detach closes the clicked tab, even when another one is current', async function () {
    this.timeout(90000); // searching for the group number can take a while
    await vscode.commands.executeCommand('tmuxtabs.newWindow');
    assert.ok(await until(() => tabs().length >= 2), `tabs: ${JSON.stringify(tabs())}`);
    await sleep(3000);
    const group = () => vscode.window.tabGroups.activeTabGroup;
    const index = group().tabs.findIndex((t) => !t.isActive);
    const target = group().tabs[index].label;
    const count = tabs().length;

    await vscode.commands.executeCommand('tmuxtabs.tabDetach', undefined, undefined);
    await sleep(500);
    assert.equal(tabs().length, count, 'a click with no position closed something');

    // VS Code's number for this group is not in the API, so find it the way a click would supply it.
    let groupId: number | undefined;
    for (let id = 0; id < 200 && groupId === undefined; id++) { // group numbers only ever go up
      await vscode.commands.executeCommand('workbench.action.pinEditor', undefined, { groupId: id, editorIndex: index }).then(undefined, () => undefined);
      await sleep(100);
      const pinned = group().tabs.find((t) => t.isPinned);
      if (pinned?.label === target) {
        groupId = id;
      }
      if (pinned) {
        await vscode.commands.executeCommand('workbench.action.unpinEditor', undefined, { groupId: id, editorIndex: group().tabs.indexOf(pinned) });
        await sleep(100);
      }
    }
    assert.ok(groupId !== undefined, 'never pinned the inactive tab');
    const at = group().tabs.findIndex((t) => t.label === target);
    await vscode.commands.executeCommand('tmuxtabs.tabDetach', undefined, { groupId, editorIndex: at });
    assert.ok(await until(() => tabs().length === count - 1), `tabs: ${JSON.stringify(tabs())}`);
    assert.ok(!group().tabs.some((t) => t.label === target), 'closed a different tab');
  });

  test('an ordinary terminal with the same name is not taken for a tmux tab', async () => {
    const ours = vscode.window.terminals.map((t) => t.name);
    assert.ok(ours.every((n) => n.includes('\u2063')), `unmarked: ${JSON.stringify(ours)}`);
    const other = vscode.window.createTerminal({ name: plain(ours[0]), location: vscode.TerminalLocation.Editor });
    await sleep(1000);
    assert.ok(!ours.includes(other.name), 'the two names are identical');
    other.dispose();
  });

  test('the panel lists sessions without helpers, and reopens a closed window', async () => {
    const { tree } = vscode.extensions.getExtension('local.tmux-tabs')!.exports;
    const roots = await tree.getChildren();
    const names: string[] = roots.map((n: { name: string }) => n.name);
    assert.ok(names.includes(SESSION) && !names.some((n) => /^tmuxtabs-\d+-\d+$/.test(n)), `sessions: ${JSON.stringify(names)}`);
    await vscode.commands.executeCommand('tmuxtabs.attach', SESSION);
    await sleep(2000);
    const children = await tree.getChildren((await tree.getChildren()).find((n: { name: string }) => n.name === SESSION));
    assert.equal(children.length, (await tmux.listWindows(SESSION)).length);
    await tmux.run(['new-session', '-d', '-s', 'elsewhere']);
    const other = (await tree.getChildren()).find((n: { name: string }) => n.name === 'elsewhere');
    assert.equal((await tree.getChildren(other)).length, 1, 'a session we are not attached to lists no windows');
    await tmux.run(['kill-session', '-t', 'elsewhere']);
    const count = tabs().length;
    vscode.window.terminals[vscode.window.terminals.length - 1].dispose();
    assert.ok(await until(() => tabs().length === count - 1), 'tab did not close');
    await sleep(2500);
    for (const child of children) {
      await vscode.commands.executeCommand('tmuxtabs.showWindow', child.window.id);
    }
    assert.ok(await until(() => tabs().length === count), `tabs: ${JSON.stringify(tabs())}`);
  });

  test('badges land on the right tab, and a chosen name shows on it', async () => {
    const { badges, owners } = vscode.extensions.getExtension('local.tmux-tabs')!.exports;
    await vscode.commands.executeCommand('tmuxtabs.attach', SESSION);
    await sleep(3000);
    const windows = await tmux.listWindows(SESSION);
    // The newest terminal number for each window, oldest first, must line up with the terminals.
    const latest = new Map<string, number>();
    for (const [n, id] of owners as Map<number, string>) {
      latest.set(id, Math.max(n, latest.get(id) ?? 0));
    }
    const names = windows.filter((w) => latest.has(w.id)).sort((a, b) => latest.get(a.id)! - latest.get(b.id)!);
    assert.deepEqual(vscode.window.terminals.map((t) => plain(t.name)), names.map((w) => windowName(w)), JSON.stringify([...owners]));

    const target = names[0];
    await tmux.run(['split-window', '-d', '-t', target.id]);
    await tmux.run(['set-option', '-w', '-t', target.id, '@tmuxtabs_state', 'waiting']);
    const badge = () => badges.provideFileDecoration(vscode.Uri.parse(`vscode-terminal:/x/${latest.get(target.id)}`))?.badge;
    assert.ok(await until(() => badge() === '!'), `badge: ${badge()}`);

    await tmux.setName(target.id, 'my own name');
    assert.ok(await until(() => tabs().includes('my own name')), JSON.stringify(tabs()));
  });

  const FIX = 'vsfix';
  const layoutOf = (name: string) => JSON.parse(fs.readFileSync(path.join(STATE_DIR, `${name}.json`), 'utf8'));

  test('attaching twice at the same moment opens each window once', async () => {
    await tmux.run(['new-session', '-d', '-s', FIX, '-n', 'one', '/bin/sh']);
    await tmux.newWindow(FIX, 'two');
    await Promise.all([1, 2].map(() => vscode.commands.executeCommand('tmuxtabs.attach', FIX)));
    await sleep(3000);
    assert.deepEqual(tabs().sort(), ['one', 'two']);
    assert.equal((await tmux.listSessions()).filter((s) => /^tmuxtabs-/.test(s)).length, 2, 'extra views');
  });

  test('a window killed while attaching does not stop the rest from opening', async () => {
    await vscode.commands.executeCommand('tmuxtabs.detachAll');
    for (const name of ['three', 'four', 'five']) {
      await tmux.newWindow(FIX, name);
    }
    const attaching = vscode.commands.executeCommand('tmuxtabs.attach', FIX);
    await until(() => tabs().length > 0);
    await tmux.run(['kill-window', '-t', `=${FIX}:five`]);
    await attaching;
    assert.ok(await until(() => tabs().length === 4 && !tabs().includes('five')), JSON.stringify(tabs()));
  });

  test('a window made elsewhere opens behind the current tab, next to a hidden one of the same name', async () => {
    vscode.window.terminals.find((t) => plain(t.name) === 'four')!.dispose();
    await sleep(3500);
    vscode.window.terminals.find((t) => plain(t.name) === 'two')!.show(false);
    await sleep(500);
    await tmux.newWindow(FIX, 'four');
    assert.ok(await until(() => tabs().includes('four')), 'the new window was taken for the hidden one');
    await sleep(1500);
    assert.equal(tabs().filter((n) => n === 'four').length, 1);
    assert.equal(plain(vscode.window.tabGroups.activeTabGroup.activeTab!.label), 'two', 'the front tab changed');
    assert.equal(plain(vscode.window.activeTerminal!.name), 'two', 'the keyboard moved');
  });

  test('a state left behind by a tool that quit is cleared', async () => {
    const w = (await tmux.listWindows(FIX)).find((x) => x.name === 'one')!;
    await tmux.setState(w.id, 'working');
    await sleep(7000);
    assert.equal((await tmux.listWindows(FIX)).find((x) => x.id === w.id)!.state, '');
  });

  test('a session ended outside VS Code keeps its windows running', async () => {
    const before = (await tmux.listWindows(FIX)).map((w) => w.id);
    await tmux.run(['kill-session', '-t', `=${FIX}`]);
    await sleep(4000);
    assert.deepEqual((await tmux.listWindows(FIX)).map((w) => w.id), before);
    await vscode.commands.executeCommand('tmuxtabs.detachAll');
    assert.deepEqual((await tmux.listWindows(FIX)).map((w) => w.id), before, 'closing the tabs stopped them');
  });

  test('after tmux restarts, the layout is kept and windows return to their places by name', async () => {
    await vscode.commands.executeCommand('tmuxtabs.attach', FIX);
    await sleep(4000);
    const order = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs.map((t) => plain(t.label)));
    const before = order();
    const saved = JSON.stringify(layoutOf(FIX).root);
    await tmux.run(['kill-server']);
    await sleep(5000);
    assert.equal(tabs().length, 0, JSON.stringify(tabs()));
    assert.equal(JSON.stringify(layoutOf(FIX).root), saved, 'the layout was overwritten');
    const names = [...before].reverse(); // so the same ids now belong to other names
    await tmux.run(['new-session', '-d', '-s', FIX, '-n', names[0], '/bin/sh']);
    for (const name of names.slice(1)) {
      await tmux.run(['new-window', '-d', '-t', `=${FIX}:`, '-n', name, '/bin/sh']);
    }
    assert.ok(await until(() => tabs().length === before.length, 15000), JSON.stringify(tabs()));
    await sleep(3000);
    assert.deepEqual(order(), before);
  });
});
