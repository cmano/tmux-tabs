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

    const rows = await drop.getChildren();
    assert.deepEqual(rows.map((r: { name?: string }) => r.name ?? r), ['zone', 'one two.txt', 'b.txt']);
    assert.equal(drop.getTreeItem(rows[1]).description, '5 bytes · just now');
    await vscode.commands.executeCommand('tmuxtabs.files.focus'); // the panel takes focus, as in real use
    await vscode.commands.executeCommand('tmuxtabs.copyPath', rows[2]);
    assert.equal(clip, two);
    await vscode.commands.executeCommand('tmuxtabs.typePath', rows[2]);
    assert.equal((await drop.getChildren())[1].name, 'b.txt', 'a file used again moves to the top');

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
