import * as fs from 'node:fs/promises';
import * as path from 'node:path';

/** A file dropped on the panel, or one already on this machine whose path was used. */
export interface Recent {
  path: string;
  name: string; // the name it had when dropped
  at: number; // when it was last dropped or used, in ms
}

export const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RECENT = 20;

/** A name that needs no quoting in a shell and can't leave the folder. */
export function safeName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? '';
  const clean = base.normalize('NFC').replace(/[^\p{L}\p{M}\p{N}._+@-]+/gu, '-').replace(/^[-.]+/, '');
  const ext = path.extname(clean).slice(0, 20);
  // 60 characters stay under the 255-byte limit on names in any alphabet.
  return Array.from(clean.slice(0, clean.length - path.extname(clean).length)).slice(0, 60).join('') + ext || 'file';
}

/** The path as a terminal types it when a file is dropped there: unusual characters get a backslash. */
export function quotePath(p: string): string {
  return p.replace(/[^\p{L}\p{M}\p{N}._+@/:,%=-]/gu, '\\$&');
}

/** Control characters would act as keys when typed, so such a path is copied under a safe name instead. */
export function typeable(p: string): boolean {
  return !/\p{Cc}/u.test(p);
}

export function sizeText(bytes: number): string {
  const units = ['bytes', 'KB', 'MB', 'GB'];
  let n = bytes;
  let i = 0;
  while (n >= 1000 && i < units.length - 1) {
    n /= 1000;
    i++;
  }
  return `${i > 0 && n < 10 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}

export function ageText(ms: number): string {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) {
    return 'just now';
  }
  if (minutes < 60) {
    return `${minutes} min ago`;
  }
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} hr ago` : `${Math.floor(hours / 24)} d ago`;
}

/** Keeps the dropped files and the list of recent ones, in one folder on the machine that runs tmux. */
export class FileStore {
  constructor(readonly dir: string) {}

  private get list(): string {
    return path.join(this.dir, '.recent.json');
  }

  /** Writes the file under a name that isn't taken, readable only by this user. */
  async save(name: string, data: Uint8Array): Promise<string> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const safe = safeName(name);
    const ext = path.extname(safe);
    const stem = safe.slice(0, safe.length - ext.length);
    for (let n = 1; ; n++) {
      const target = path.join(this.dir, n === 1 ? safe : `${stem}-${n}${ext}`);
      let handle: fs.FileHandle;
      try {
        handle = await fs.open(target, 'wx', 0o600);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
          continue;
        }
        throw e;
      }
      try {
        await handle.writeFile(data);
      } catch (e) {
        await fs.unlink(target).catch(() => undefined); // half a file is no use, e.g. when the disk is full
        throw e;
      } finally {
        await handle.close();
      }
      return target;
    }
  }

  /** Recent files that still exist, newest first. */
  async recent(now = Date.now()): Promise<(Recent & { size: number })[]> {
    const found = await Promise.all((await this.read()).filter((r) => now - r.at < KEEP_MS).map(async (r) => {
      const stat = await fs.stat(r.path).catch(() => undefined);
      return stat ? [{ ...r, size: stat.isDirectory() ? -1 : stat.size }] : [];
    }));
    return found.flat();
  }

  /** Puts files at the top of the list. */
  async remember(files: { path: string; name: string }[], now = Date.now()): Promise<void> {
    const paths = new Set(files.map((f) => f.path));
    const old = (await this.read()).filter((r) => !paths.has(r.path));
    await this.write([...files.map((f) => ({ path: f.path, name: f.name, at: now })), ...old].slice(0, MAX_RECENT));
    // Using a copy again starts its week over.
    for (const p of paths) {
      if (path.dirname(p) === this.dir) {
        await fs.utimes(p, now / 1000, now / 1000).catch(() => undefined);
      }
    }
  }

  /** Takes a file off the list. The file itself stays. */
  async forget(file: string): Promise<void> {
    await this.write((await this.read()).filter((r) => r.path !== file));
  }

  private async write(list: Recent[]): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const temp = `${this.list}.${process.pid}`;
    await fs.writeFile(temp, JSON.stringify(list), { mode: 0o600 });
    await fs.rename(temp, this.list);
  }

  /** Deletes copies not used for a week. Only plain files directly in our own folder are touched. */
  async cleanup(now = Date.now()): Promise<void> {
    for (const entry of await fs.readdir(this.dir, { withFileTypes: true }).catch(() => [])) {
      const file = path.join(this.dir, entry.name);
      if (!entry.isFile() || file === this.list) {
        continue;
      }
      const stat = await fs.lstat(file).catch(() => undefined);
      if (stat && now - stat.mtimeMs >= KEEP_MS) {
        await fs.unlink(file).catch(() => undefined);
      }
    }
  }

  private async read(): Promise<Recent[]> {
    try {
      const all: unknown = JSON.parse(await fs.readFile(this.list, 'utf8'));
      return Array.isArray(all)
        ? all.filter((r): r is Recent => typeof r?.path === 'string' && typeof r.name === 'string' && typeof r.at === 'number')
        : [];
    } catch {
      return [];
    }
  }
}
