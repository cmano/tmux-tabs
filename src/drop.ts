import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { FileStore, Recent, ageText, quotePath, sizeText, typeable } from './files';

const LARGE = 50 * 1000 * 1000;

type Row = 'zone' | (Recent & { size: number });

/** Picks the tab in front now, and returns how to type into it later. Undefined when no tmux tab is in front. */
export type Target = () => { label: string; type: (text: string) => Promise<void> } | undefined;

/** The "Drop files" part of the panel: a place to drop files, and the recent ones. */
export class DropView implements vscode.TreeDataProvider<Row>, vscode.TreeDragAndDropController<Row> {
  readonly dropMimeTypes = ['files', 'text/uri-list'];
  readonly dragMimeTypes: string[] = [];
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;

  /** Replaced in tests, which must not touch the user's clipboard. */
  clipboard: Pick<vscode.Clipboard, 'writeText'> = vscode.env.clipboard;

  constructor(private readonly store: FileStore, private readonly target: Target) {}

  refresh(): void {
    this.changed.fire();
  }

  async getChildren(row?: Row): Promise<Row[]> {
    return row ? [] : ['zone', ...(await this.store.recent())];
  }

  getTreeItem(row: Row): vscode.TreeItem {
    if (row === 'zone') {
      const zone = new vscode.TreeItem('Drop files here');
      zone.id = 'zone';
      zone.iconPath = new vscode.ThemeIcon('cloud-upload');
      zone.tooltip = 'Drop files anywhere in this list. Their paths are typed into the tmux tab in front and copied, ready to paste.';
      return zone;
    }
    const item = new vscode.TreeItem(row.name);
    item.id = row.path;
    item.iconPath = row.size < 0 ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
    item.resourceUri = vscode.Uri.from({ scheme: 'tmuxtabs-file', path: row.path }); // picks the icon for its type
    item.description = [row.size < 0 ? '' : sizeText(row.size), ageText(Date.now() - row.at)].filter(Boolean).join(' · ');
    item.tooltip = `${row.path}\nClick to type this path into the tab in front.`;
    item.contextValue = 'file';
    item.command = { command: 'tmuxtabs.typePath', title: 'Type path', arguments: [row] };
    return item;
  }

  async handleDrop(_row: Row | undefined, data: vscode.DataTransfer, token: vscode.CancellationToken): Promise<void> {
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

  /** Types the path into the tab in front again. */
  async type(row: Row): Promise<void> {
    if (row !== 'zone') {
      await this.use([row], this.target());
    }
  }

  async copy(row: Row): Promise<void> {
    if (row !== 'zone') {
      await this.clipboard.writeText(quotePath(row.path));
      vscode.window.setStatusBarMessage(`Copied the path of ${row.name}`, 4000);
    }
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
    this.refresh();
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
