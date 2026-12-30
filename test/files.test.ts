import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test, after } from 'node:test';
import * as assert from 'node:assert/strict';
import { FileStore, KEEP_MS, ageText, quotePath, safeName, sizeText, typeable } from '../src/files';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tmuxtabs-files-'));
after(() => fs.rmSync(root, { recursive: true }));

test('safeName needs no quoting and stays in the folder', () => {
  assert.equal(safeName('Screenshot 2026-12-29 at 3.00.00\u202fPM.png'), 'Screenshot-2026-12-29-at-3.00.00-PM.png');
  assert.equal(safeName('../../.ssh/authorized_keys'), 'authorized_keys');
  assert.equal(safeName('..\\..\\evil.txt'), 'evil.txt');
  assert.equal(safeName('.recent.json'), 'recent.json');
  assert.equal(safeName("a'; $(x)\n.txt"), 'a-x-.txt');
  assert.equal(safeName('résumé 写真.pdf'), 'résumé-写真.pdf');
  assert.equal(safeName('..'), 'file');
  assert.ok(Buffer.byteLength(safeName(`${'写'.repeat(300)}.png`)) < 250);
  for (const name of ['-rf', '~', 'a b.txt', '*?.md']) {
    assert.equal(quotePath(safeName(name)), safeName(name));
  }
});

test('quotePath gives a shell the same path back', () => {
  const odd = "/tmp/it's a $(test) & \"more\" ~*[x]!.txt";
  assert.equal(require('node:child_process').execFileSync('/bin/sh', ['-c', `printf %s ${quotePath(odd)}`], { encoding: 'utf8' }), odd);
  assert.equal(typeable(odd), true);
  assert.equal(typeable('/tmp/a\nb'), false);
});

test('sizes and ages read naturally', () => {
  assert.deepEqual([0, 999, 1500, 25_000, 3_200_000].map(sizeText), ['0 bytes', '999 bytes', '1.5 KB', '25 KB', '3.2 MB']);
  assert.deepEqual([0, 5 * 60e3, 3 * 3600e3, 50 * 3600e3].map(ageText), ['just now', '5 min ago', '3 hr ago', '2 d ago']);
});

test('files are saved privately, never over another', async () => {
  const store = new FileStore(path.join(root, 'save'));
  const a = await store.save('a b.txt', Buffer.from('one'));
  const b = await store.save('a b.txt', Buffer.from('two'));
  assert.deepEqual([a, b].map((p) => path.basename(p)), ['a-b.txt', 'a-b-2.txt']);
  assert.equal(fs.readFileSync(a, 'utf8') + fs.readFileSync(b, 'utf8'), 'onetwo');
  assert.equal(fs.statSync(a).mode & 0o777, 0o600);
  assert.equal(fs.statSync(store.dir).mode & 0o777, 0o700);
});

test('recent files: newest first, no repeats, gone ones left out', async () => {
  const store = new FileStore(path.join(root, 'recent'));
  const a = await store.save('a', Buffer.from('a'));
  const b = await store.save('b', Buffer.from('b'));
  await store.remember([{ path: a, name: 'a' }]);
  await store.remember([{ path: b, name: 'b' }]);
  await store.remember([{ path: a, name: 'a' }]);
  assert.deepEqual((await store.recent()).map((r) => r.name), ['a', 'b']);
  fs.unlinkSync(a);
  assert.deepEqual((await store.recent()).map((r) => r.name), ['b']);
});

test('cleanup deletes only our own copies unused for a week', async () => {
  const store = new FileStore(path.join(root, 'clean'));
  const old = await store.save('old', Buffer.from('x'));
  const used = await store.save('used', Buffer.from('x'));
  const outside = path.join(root, 'outside');
  fs.writeFileSync(outside, 'mine');
  fs.symlinkSync(outside, path.join(store.dir, 'link'));
  const past = (Date.now() - KEEP_MS - 1000) / 1000;
  for (const f of [old, used, outside]) {
    fs.utimesSync(f, past, past);
  }
  await store.remember([{ path: used, name: 'used' }, { path: outside, name: 'outside' }]);
  await store.cleanup();
  assert.deepEqual([old, used, outside].map((f) => fs.existsSync(f)), [false, true, true]);
  assert.equal((await store.recent()).length, 2);
  assert.equal((await store.recent(Date.now() + KEEP_MS)).length, 0);
});
