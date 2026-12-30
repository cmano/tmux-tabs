import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { FileStore, Recent, ageText, quotePath, sizeText, typeable } from './files';
import { Panel } from './panel';

const LARGE = 50 * 1000 * 1000;

type RecentFile = Recent & { size: number };

const PICTURE = /\.(png|jpe?g|gif|webp|bmp)$/i;
const PICTURE_MAX = 20 * 1000 * 1000;
/** Files VS Code can't show. On this computer they open in their own app instead. */
const OUTSIDE = /\.(pdf|docx?|xlsx?|pptx?|pages|numbers|key|heic)$/i;

/** Picks the tab in front now, and returns how to type into it later. Undefined when no tmux tab is in front. */
export type Target = () => { label: string; type: (text: string) => Promise<void> } | undefined;

/**
 * The place to drop files, and what can be done with the recent ones. The place is one of VS Code's own
 * lists with a single row, because over a page of ours VS Code only lets files drop with Shift held.
 */
export class DropView implements vscode.TreeDataProvider<'zone'>, vscode.TreeDragAndDropController<'zone'> {
  readonly dropMimeTypes = ['files', 'text/uri-list'];
  readonly dragMimeTypes: string[] = [];
  private readonly changed = new vscode.EventEmitter<void>();
  /** The recent files changed. */
  readonly onDidChange = this.changed.event;

  /** Replaced in tests, which must not touch the user's clipboard. */
  clipboard: Pick<vscode.Clipboard, 'writeText'> = vscode.env.clipboard;

  constructor(private readonly store: FileStore, private readonly target: Target) {}

  getChildren(row?: 'zone'): 'zone'[] {
    return row ? [] : ['zone'];
  }

  getTreeItem(): vscode.TreeItem {
    const zone = new vscode.TreeItem('Drop files here');
    zone.iconPath = new vscode.ThemeIcon('cloud-upload');
    zone.tooltip = 'Drop files anywhere in this part. Their paths are typed into the tmux tab in front and copied, ready to paste.';
    return zone;
  }

  recent(): Promise<RecentFile[]> {
    return this.store.recent();
  }

  async handleDrop(_row: 'zone' | undefined, data: vscode.DataTransfer, token: vscode.CancellationToken): Promise<void> {
    const target = this.target(); // chosen now: a slow copy must not type into a tab picked later
    const files: vscode.DataTransferFile[] = [];
    for (const [, item] of data) {
      const file = item.asFile();
      if (file) {
        files.push(file);
      }
    }
    const got: { path: string; name: string }[] = [];
    const failed: string[] = [];
    if (files.length > 0) {
      await vscode.window.withProgress({ location: { viewId: 'tmuxtabs.files' } }, async () => {
        for (const file of files) {
          if (token.isCancellationRequested) {
            return;
          }
          try {
            const at = await this.bring(file);
            if (at) {
              got.push({ path: at, name: file.name });
            }
          } catch (e) {
            failed.push(`${file.name}: ${e instanceof Error ? e.message : String(e)}`);
          }
        }
      });
    } else {
      // Dragged from VS Code's own file list, so already on this machine.
      for (const line of ((await data.get('text/uri-list')?.asString()) ?? '').split(/\r?\n/)) {
        if (!line || line.startsWith('#')) {
          continue;
        }
        const uri = vscode.Uri.parse(line);
        const here = uri.scheme === 'file' || uri.scheme === 'vscode-remote';
        if (here && typeable(uri.fsPath) && (await fs.stat(uri.fsPath).catch(() => undefined))) {
          got.push({ path: uri.fsPath, name: path.basename(uri.fsPath) });
        } else {
          failed.push(`${path.posix.basename(uri.path)}: it isn't a file on this machine`);
        }
      }
    }
    if (failed.length > 0) {
      void vscode.window.showErrorMessage(`tmux Tabs: couldn't add ${failed.join('; ')}`);
    }
    if (got.length > 0) {
      await this.use(got, target);
      await this.store.cleanup();
    }
  }

  /** Something done to one of the recent files. A path that isn't in the list is ignored. */
  async act(what: 'open' | 'copy' | 'type' | 'forget', file: string): Promise<void> {
    const row = (await this.recent()).find((r) => r.path === file);
    if (!row) {
      this.changed.fire(); // deleted since it was drawn
      return;
    }
    const uri = vscode.Uri.file(row.path);
    if (what === 'type') {
      await this.use([row], this.target());
    } else if (what === 'copy') {
      await this.clipboard.writeText(quotePath(row.path));
      vscode.window.setStatusBarMessage(`Copied the path of ${row.name}`, 4000);
    } else if (what === 'forget') {
      await this.store.forget(row.path);
      this.changed.fire();
    } else if (row.size < 0) {
      await vscode.commands.executeCommand(vscode.env.remoteName ? 'revealInExplorer' : 'revealFileInOS', uri);
    } else if (OUTSIDE.test(row.path) && !vscode.env.remoteName) {
      await vscode.env.openExternal(uri);
    } else {
      await vscode.commands.executeCommand('vscode.open', uri);
    }
  }

  /** A picture pasted into the panel. It has no file yet, so it always gets one. */
  async paste(name: string, data: Uint8Array): Promise<void> {
    const target = this.target();
    const now = new Date();
    const two = (n: number) => String(n).padStart(2, '0');
    const time = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())} at ${two(now.getHours())}.${two(now.getMinutes())}.${two(now.getSeconds())}`;
    const title = name || `Pasted ${time}.png`;
    await this.use([{ path: await this.store.save(title, data), name: title }], target);
  }

  /** The dropped file's path on this machine, copying it here first if needed. Undefined if the user said no. */
  private async bring(file: vscode.DataTransferFile): Promise<string | undefined> {
    const stat = file.uri ? await vscode.workspace.fs.stat(file.uri).then((s) => s, () => undefined) : undefined;
    // With no SSH in between the file is already here. Temporary ones, like a screenshot's thumbnail, soon go away.
    if (!vscode.env.remoteName && file.uri?.scheme === 'file' && stat && typeable(file.uri.fsPath) && !(await isTemporary(file.uri.fsPath))) {
      return file.uri.fsPath;
    }
    if (stat && stat.type & vscode.FileType.Directory) {
      throw new Error("folders can't be copied, only files. Zip it first");
    }
    if (stat && stat.size > LARGE) {
      const yes = await vscode.window.showWarningMessage(`${file.name} is ${sizeText(stat.size)}. Copying it may take a while.`, { modal: true }, 'Copy');
      if (!yes) {
        return undefined;
      }
    }
    return this.store.save(file.name, await file.data());
  }

  private async use(files: { path: string; name: string }[], target: ReturnType<Target>): Promise<void> {
    const text = files.map((f) => quotePath(f.path)).join(' ');
    const what = files.length === 1 ? 'The path' : `${files.length} paths`;
    await this.clipboard.writeText(text);
    await this.store.remember(files.map(({ path: p, name }) => ({ path: p, name })));
    this.changed.fire();
    try {
      if (target) {
        await target.type(`${text} `);
        vscode.window.setStatusBarMessage(`${what} went into ${target.label}, and can be pasted elsewhere`, 5000);
        return;
      }
    } catch {
      // The tab went away. The clipboard still has the path.
    }
    void vscode.window.showInformationMessage(`${what} ${files.length === 1 ? 'is' : 'are'} copied. Paste into any tab.`);
  }
}

async function isTemporary(file: string): Promise<boolean> {
  const real = (p: string) => fs.realpath(p).catch(() => p);
  const [at, ...temps] = await Promise.all([real(file), real(os.tmpdir()), real('/tmp')]);
  // On a Mac, screenshot thumbnails sit in a sibling of the temp folder, all under /var/folders.
  return [...temps, '/private/var/folders'].some((t) => at.startsWith(t + path.sep));
}

/** The "Recent files" panel. */
export function recentPanel(drop: DropView, media: vscode.Uri): Panel {
  const stamp = (f: RecentFile) => `${f.path}:${f.at}:${f.size}`;
  const model = async () => ({
    files: (await drop.recent()).map((f) => ({
      path: f.path,
      name: f.name,
      kind: f.size < 0 ? 'folder' : path.extname(f.name).slice(1, 5).toLowerCase() || 'file',
      about: [f.size < 0 ? 'folder' : sizeText(f.size), ageText(Date.now() - f.at)].join(' \u00b7 '),
      picture: PICTURE.test(f.path) && f.size > 0 && f.size <= PICTURE_MAX,
      stamp: stamp(f),
    })),
  });
  const panel: Panel = new Panel('files', media, model, async (m) => {
    try {
      if (m.do === 'open' || m.do === 'copy' || m.do === 'type' || m.do === 'forget') {
        await drop.act(m.do, String(m.path));
      } else if (m.do === 'paste' && m.data) {
        await drop.paste(String(m.name ?? ''), Buffer.from(m.data));
      } else if (m.do === 'thumb') {
        const file = (await drop.recent()).find((f) => f.path === m.path); // only files on the list are ever read
        if (file && PICTURE.test(file.path) && file.size <= PICTURE_MAX) {
          await panel.send({ type: 'thumb', stamp: stamp(file), data: new Uint8Array(await fs.readFile(file.path)) });
        }
      }
    } catch (e) {
      void vscode.window.showErrorMessage(`tmux Tabs: ${e instanceof Error ? e.message : String(e)}`);
    }
  });
  return panel;
}
