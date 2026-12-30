import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { Tmux } from '../src/tmux';

const SESSION = 'droptest';
const STATE_DIR = process.env.TMUXTABS_STATE_DIR || '';
const tmux = new Tmux({ socket: process.env.TMUXTABS_SOCKET || '' });
const api = () => vscode.extensions.getExtension('local.tmux-tabs')!.exports;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, ms = 8000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end && !cond(); ) {
    await sleep(200);
  }
  return cond();
}

suite('dropping files', function () {
  this.timeout(60000);

  suiteSetup(async () => {
    await tmux.run(['new-session', '-d', '-s', SESSION, '-x', '200', 'cat']);
    await tmux.run(['set-option', '-g', 'default-command', '/bin/sh']);
    await vscode.extensions.getExtension('local.tmux-tabs')!.activate();
  });

  suiteTeardown(async () => {
    vscode.window.terminals.forEach((t) => t.dispose());
    await sleep(500);
    await tmux.run(['kill-server']).catch(() => undefined);
  });

  test('dropped files are copied, typed into the tab in front, and listed', async () => {
    await vscode.commands.executeCommand('tmuxtabs.attach', SESSION);
    assert.ok(await until(() => vscode.window.terminals.length > 0), 'nothing attached');
    const drop = api().drop;
    let clip = '';
    drop.clipboard = { writeText: async (text: string) => void (clip = text) };
    const none = new vscode.CancellationTokenSource().token;
    const files = (all: [string, string][]) => ({
      get: () => undefined,
      *[Symbol.iterator]() {
        for (const [name, text] of all) {
          yield ['files', { asFile: () => ({ name, data: async () => Buffer.from(text) }) }];
        }
      },
    });
    // With the scrollback: the window shrinks to fit its tab, which can push the start of the text off screen.
    const screens = async () => (await Promise.all((await tmux.listWindows(SESSION)).map((w) => tmux.run(['capture-pane', '-p', '-J', '-S', '-', '-t', w.id])))).join('\n').replace(/\n/g, '');
    const dir = path.join(STATE_DIR, 'files');
    await vscode.commands.executeCommand('workbench.action.focusFirstEditorGroup');
    assert.ok(await until(() => api().tabActive()), 'no tab in front');
    await drop.handleDrop(undefined, files([['one two.txt', 'first'], ['b.txt', 'second']]), none);
    const [one, two] = [path.join(dir, 'one-two.txt'), path.join(dir, 'b.txt')];
    assert.equal(fs.readFileSync(one, 'utf8') + fs.readFileSync(two, 'utf8'), 'firstsecond');
    assert.equal(clip, `${one} ${two}`);
    await sleep(1000);
    assert.ok((await screens()).includes(`${one} ${two}`), 'the paths were not typed');

    const { recent } = api();
    const listed = async () => (await recent.model()).files as { name: string; path: string; about: string; picture: boolean }[];
    const rows = await listed();
    assert.deepEqual(rows.map((r) => r.name), ['one two.txt', 'b.txt']);
    assert.equal(rows[0].about, '5 bytes \u00b7 just now');
    await vscode.commands.executeCommand('tmuxtabs.recent.focus'); // the panel takes focus, as in real use
    assert.ok(await until(() => recent.ready), 'the page never started');
    await vscode.commands.executeCommand('tmuxtabs.copyPath', { path: rows[1].path });
    assert.equal(clip, two);
    await recent.receive({ do: 'copy', path: '/etc/hosts' });
    assert.equal(clip, two, 'took a path that is not in the list');
    await recent.receive({ do: 'type', path: two });
    assert.equal((await listed())[0].name, 'b.txt', 'a file used again moves to the top');
    await recent.receive({ do: 'open', path: one });
    assert.ok(await until(() => vscode.window.tabGroups.activeTabGroup.activeTab?.label === 'one-two.txt'), 'the file did not open');
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
    await recent.receive({ do: 'forget', path: one });
    assert.deepEqual((await listed()).map((r) => r.name), ['b.txt']);
    assert.ok(fs.existsSync(one), 'removing from the list deleted the file');

    // A pasted picture has no file yet, so it gets one.
    const dot = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    await recent.receive({ do: 'paste', name: '', data: new Uint8Array(dot) });
    const pasted = (await listed())[0];
    assert.match(pasted.name, /^Pasted .*\.png$/);
    assert.ok(pasted.picture);
    assert.ok(fs.readFileSync(pasted.path).equals(dot));
    assert.equal(clip, pasted.path);

    // From VS Code's own file list: used where it is, not copied.
    const count = fs.readdirSync(dir).length;
    await drop.handleDrop(undefined, new vscode.DataTransfer(), none);
    const list = new vscode.DataTransfer();
    list.set('text/uri-list', new vscode.DataTransferItem(vscode.Uri.file(path.join(STATE_DIR, 'files', 'b.txt')).toString()));
    await drop.handleDrop(undefined, list, none);
    assert.equal(clip, two);
    assert.equal(fs.readdirSync(dir).length, count);

    await vscode.commands.executeCommand('tmuxtabs.detachAll');
    await drop.handleDrop(undefined, files([['c.txt', 'third']]), none);
    assert.equal(clip, path.join(dir, 'c.txt'), 'without a tab the path is still copied');
  });
});
