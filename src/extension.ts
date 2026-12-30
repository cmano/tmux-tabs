import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Tmux, TmuxWindow, findTmux, isGone } from './tmux';
import {
  LayoutNode,
  RawNode,
  SavedLayout,
  WindowRef,
  fromRaw,
  leaves,
  normalize,
  parseSaved,
  resolveWindows,
  toEditorLayout,
  toolOf, codexState, isShell,
  uniqueLabel,
  windowName,
} from './layout';

interface Tab {
  label: string; // the terminal's name, which is how a tab is matched
  terminal: vscode.Terminal;
  view: string;
  ref: WindowRef;
  tool: string; // which icon the tab has: an AI tool's name, or ''
}

/** Open tabs, keyed by tmux window id (e.g. "@3"). */
const tabs = new Map<string, Tab>();
/** Windows whose icon looked wrong on the last pass. A tab is replaced only after two in a row. */
const wrongIcon = new Set<string>();
/** New names seen on the last pass. A tab is renamed only after the same name twice, so a quick command does not rename it. */
const pendingName = new Map<string, string>();
/** Windows the user closed. They stay in tmux and come back with "Show hidden window". */
let hidden: WindowRef[] = [];
let session: string | undefined;
/** Saving is off until the layout has been restored, so a half-built layout never overwrites the file. */
let ready = false;
/** Set when VS Code is shutting down or reloading. Closing terminals then must not count as hiding windows. */
let shuttingDown = false;
let lastSaved = '';
let counter = 0;
let renaming = false;
/** The tmux server our window ids belong to. */
let server = '';
/** The session can't be found: ended, or tmux stopped. Nothing is saved until it is back. */
let gone = false;
/** When a tab was first seen without its editor tab, or 0. */
let missingSince = 0;

/** Changes to the tabs run one at a time, or two of them can each open a tab for the same window. */
let queue: Promise<unknown> = Promise.resolve();
let busy = 0;
function locked<T>(work: () => Promise<T>): Promise<T> {
  busy++;
  const run = queue.then(work).finally(() => busy--);
  queue = run.catch(() => undefined);
  return run;
}
/** Closed tabs waiting to be counted as hidden. Keyed by window id. */
const pendingHide = new Map<string, NodeJS.Timeout>();
const HIDE_DELAY_MS = 1500;

function makeTmux(): Tmux {
  const config = vscode.workspace.getConfiguration('tmuxtabs');
  return new Tmux({
    binary: findTmux(config.get<string>('tmuxPath') || undefined),
    // TMUXTABS_SOCKET lets the VS Code tests use a private tmux server.
    socket: process.env.TMUXTABS_SOCKET || config.get<string>('socket') || '',
  });
}

/** Layout files live on the tmux machine, so they follow the session over Remote-SSH. */
function layoutPath(name: string): string {
  // TMUXTABS_STATE_DIR lets the VS Code tests keep their layout files out of ~/.tmuxtabs.
  const dir = process.env.TMUXTABS_STATE_DIR || path.join(os.homedir(), '.tmuxtabs');
  return path.join(dir, `${name.replace(/[^A-Za-z0-9_.-]/g, '_')}.json`);
}

function readSaved(name: string): SavedLayout | undefined {
  try {
    return parseSaved(fs.readFileSync(layoutPath(name), 'utf8'));
  } catch {
    return undefined;
  }
}

function writeSaved(saved: SavedLayout): void {
  const file = layoutPath(saved.session);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`; // another VS Code window may be saving too
  fs.writeFileSync(tmp, JSON.stringify(saved, null, 2));
  fs.renameSync(tmp, file);
}

/** Invisible, and on every label of ours, so an ordinary terminal with the same name is never taken for a tmux tab. */
const OURS = '\u2063';

/** The label a window's tab should have, unlike every other terminal and editor tab. */
function labelFor(w: TmuxWindow): string {
  const own = tabs.get(w.id);
  const taken = new Set([
    ...vscode.window.terminals.filter((t) => t !== own?.terminal).map((t) => t.name),
    ...vscode.window.tabGroups.all.flatMap((g) => g.tabs.map((t) => t.label)).filter((l) => l !== own?.label),
  ]);
  return uniqueLabel(windowName(w) + OURS, taken, own?.label);
}

/** Set on activation: this extension's folder, and a folder it may write to. */
let iconDirs: { media: vscode.Uri; storage: vscode.Uri };

/** The green bar that marks a tab as kept running by tmux, like tmux's status bar. */
const TMUX_BAR = '<rect x="0" y="19" width="24" height="5" rx="1" fill="#3fb950"/>';

/**
 * The Claude logo with the tmux bar under it, built from the installed Claude extension's
 * logo so that no copy of it is kept here. Undefined when that extension is missing.
 */
function claudeIcon(): vscode.Uri | undefined {
  const extension = vscode.extensions.getExtension('anthropic.claude-code');
  if (!extension) {
    return undefined;
  }
  try {
    const logo = fs.readFileSync(path.join(extension.extensionPath, 'resources', 'claude-logo.svg'), 'utf8');
    const shapes = logo.match(/<path\b[^>]*>(<\/path>)?/g);
    if (!shapes) {
      return undefined;
    }
    const fill = /<svg\b[^>]*\bfill="([^"]+)"/.exec(logo)?.[1] ?? '#D97757';
    fs.mkdirSync(iconDirs.storage.fsPath, { recursive: true });
    const file = path.join(iconDirs.storage.fsPath, 'claude-tmux.svg');
    fs.writeFileSync(
      file,
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="16" height="16"><g fill="${fill}" transform="translate(3.6 0) scale(0.7)">${shapes.join('')}</g>${TMUX_BAR}</svg>`
    );
    return vscode.Uri.file(file);
  } catch {
    return undefined;
  }
}

function tabIcon(tool: string): vscode.TerminalOptions['iconPath'] {
  const media = (name: string) => vscode.Uri.joinPath(iconDirs.media, name);
  if (tool === 'claude') {
    return claudeIcon() ?? media('claude-fallback.svg');
  }
  const name = tool || 'shell';
  return { light: media(`${name}-light.svg`), dark: media(`${name}-dark.svg`) };
}

/** Creates a terminal tab on a new view of window `w`. */
// Badges. VS Code asks for one per terminal tab, identified only by a number in its address.
// The first new number asked about while we are creating a tab is that tab's.
const owners = new Map<number, string>(); // terminal number -> window id
let expecting: string | undefined;
let highest = 0;
const states = new Map<string, string>(); // window id -> working, waiting or done
/** Windows with a state but back at a shell on the last pass. */
const leftover = new Set<string>();
const badgesChanged = new vscode.EventEmitter<undefined>();
const MARKS: Record<string, [string, string, string]> = {
  working: ['\u25cf', 'charts.blue', 'Claude is working'],
  waiting: ['!', 'list.warningForeground', 'Claude is waiting for you'],
  done: ['\u2713', 'testing.iconPassed', 'Claude finished'],
};

const badges: vscode.FileDecorationProvider = {
  onDidChangeFileDecorations: badgesChanged.event,
  provideFileDecoration(uri) {
    if (uri.scheme !== 'vscode-terminal') {
      return undefined;
    }
    const number = Number(uri.path.split('/').pop());
    if (expecting && number > highest) {
      owners.set(number, expecting);
      expecting = undefined;
    }
    highest = Math.max(highest, number);
    const windowId = owners.get(number);
    const mark = windowId && tabs.has(windowId) ? MARKS[states.get(windowId) ?? ''] : undefined;
    return mark && new vscode.FileDecoration(mark[0], mark[2], new vscode.ThemeColor(mark[1]));
  },
};

/** Takes in what Claude is doing in each window. A finished mark goes once you are looking at the tab. */
async function updateStates(tmux: Tmux, windows: TmuxWindow[]): Promise<void> {
  let changed = false;
  for (const w of windows) {
    // A tool that quit without clearing its state would hand it to the next one started here.
    if (!w.state || w.panes > 1 || !isShell(w.command)) {
      leftover.delete(w.id);
    } else if (leftover.has(w.id)) {
      await tmux.clearState(w.id).catch(() => undefined);
      w.state = '';
    } else {
      leftover.add(w.id);
    }
    if (toolOf(w.command) === 'codex') {
      const next = codexState(w.title, w.state ?? '');
      if (next !== (w.state ?? '')) {
        await tmux.setState(w.id, next).catch(() => undefined);
        w.state = next;
      }
    }
    let state = toolOf(w.command) !== '' || w.panes > 1 ? (w.state ?? '') : '';
    const tab = tabs.get(w.id);
    const front = vscode.window.tabGroups.activeTabGroup.activeTab?.label;
    if (state === 'done' && tab && vscode.window.state.focused && front === tab.label) {
      await tmux.clearState(w.id).catch(() => undefined);
      state = '';
    }
    if ((states.get(w.id) ?? '') !== state) {
      states.set(w.id, state);
      changed = true;
    }
  }
  if (changed) {
    badgesChanged.fire(undefined);
  }
}

async function createTab(tmux: Tmux, w: TmuxWindow, viewColumn?: number, preserveFocus = false): Promise<Tab> {
  expecting = w.id;
  const tab = await makeTab(tmux, w, viewColumn, preserveFocus).catch((e) => {
    expecting = undefined;
    throw e;
  });
  for (let i = 0; i < 40 && expecting === w.id; i++) {
    await pause(25);
  }
  return tab;
}

async function makeTab(tmux: Tmux, w: TmuxWindow, viewColumn?: number, preserveFocus = false): Promise<Tab> {
  // A view name unique to this process, so it never collides with an old view.
  const view = `tmuxtabs-${process.pid}-${++counter}`;
  await tmux.createView(session!, view, w.id);

  const label = labelFor(w);
  const tool = toolOf(w.command);
  const terminal = vscode.window.createTerminal({
    name: label,
    iconPath: tabIcon(tool),
    // Don't let VS Code bring the terminal back after a reload: it would be a leftover nothing tracks.
    isTransient: true,
    shellPath: tmux.binary,
    shellArgs: tmux.attachArgs(view),
    cwd: vscode.workspace.workspaceFolders?.[0]?.uri,
    location: { viewColumn: viewColumn ?? vscode.ViewColumn.Active, preserveFocus },
  });
  return { label, terminal, view, ref: { id: w.id, name: w.name }, tool };
}

/**
 * Opens one editor tab that shows window `w` of the current session. Call it only inside `locked`.
 * To open tabs without `focus`, wrap the call in `behind`.
 */
async function openTab(tmux: Tmux, w: TmuxWindow, viewColumn?: number, focus = true): Promise<void> {
  if (!session || tabs.has(w.id)) {
    return; // already open: attaching twice must not make a second tab
  }
  const tab = await createTab(tmux, w, viewColumn, !focus);
  tabs.set(w.id, tab);
  if (focus) {
    tab.terminal.show(false);
  }
}

/**
 * Opens tabs behind the one in front, which keeps the keyboard. VS Code always puts a new terminal
 * in front, so this brings back what was covered: once, at the end, or the tabs would come out in
 * reverse order.
 */
async function behind(open: () => Promise<void>): Promise<void> {
  const group = vscode.window.tabGroups.activeTabGroup;
  const front = group.activeTab;
  const count = tabs.size;
  await open();
  if (tabs.size === count) {
    return;
  }
  await until(() => front === undefined || group.activeTab !== front);
  const index = front && group.isActive && group.activeTab !== front ? group.tabs.indexOf(front) : -1;
  if (index >= 0) {
    await vscode.commands.executeCommand('workbench.action.openEditorAtIndex', index);
  }
}

const GROUP_NAMES = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth'];

/**
 * Gives a window's tab the right icon. VS Code cannot change the icon of an open terminal, so
 * this opens a new one in the same group and position, then closes the old one. tmux keeps
 * everything running. Like renaming, it waits while a file is in front in that group. The keyboard
 * stays where it was.
 */
async function replaceTab(tmux: Tmux, w: TmuxWindow): Promise<void> {
  const old = tabs.get(w.id);
  if (!old || !session) {
    return;
  }
  const groups = vscode.window.tabGroups.all;
  const group = groups.find((g) => g.tabs.some((t) => t.label === old.label));
  const front = group?.tabs.find((t) => t.isActive);
  if (!group || !front) {
    return;
  }
  const previous = front.label === old.label ? undefined : [...tabs.values()].find((x) => x.label === front.label);
  if (front.label !== old.label && !previous) {
    return;
  }
  const position = group.tabs.findIndex((t) => t.label === old.label) + 1;
  const focused = vscode.window.tabGroups.activeTabGroup.viewColumn;
  const hadFocus = group.isActive;
  renaming = true;
  try {
    // VS Code opens a new tab to the right of the one in front, so bring the old one there first.
    if (previous) {
      old.terminal.show(true);
      await until(() => group.activeTab?.label === old.label);
    }
    // New before old, so a group with one tab is never emptied and closed by VS Code.
    const tab = await createTab(tmux, w, group.viewColumn, previous !== undefined || !hadFocus);
    tabs.set(w.id, tab); // the old terminal closing is now not a user closing a window
    old.terminal.dispose();
    await tmux.killView(old.view).catch(() => undefined);
    (previous ?? tab).terminal.show(!hadFocus);
    await pause(200);
    if (group.tabs.findIndex((t) => t.label === tab.label) + 1 === position) {
      return;
    }
    // The user has new tabs open somewhere else. Only the current tab can be moved.
    tab.terminal.show(false);
    await until(() => vscode.window.activeTerminal === tab.terminal);
    if (vscode.window.activeTerminal === tab.terminal) {
      await vscode.commands.executeCommand('moveActiveEditor', { to: 'position', by: 'tab', value: position });
      await pause(100);
    }
    previous?.terminal.show(false);
    const name = GROUP_NAMES[focused - 1];
    if (focused !== group.viewColumn && name) {
      await vscode.commands.executeCommand(`workbench.action.focus${name}EditorGroup`);
    }
  } finally {
    renaming = false;
  }
}

/** The current layout as the file stores it: editor groups, the windows in each, and the hidden list. */
async function currentLayout(): Promise<{ root: LayoutNode } | undefined> {
  const raw = await vscode.commands.executeCommand<RawNode>('vscode.getEditorLayout');
  const groups = [...vscode.window.tabGroups.all].sort((a, b) => a.viewColumn - b.viewColumn);
  const perLeaf: WindowRef[][] = groups.map((g) =>
    g.tabs.flatMap((t) => {
      const tab = [...tabs.values()].find((x) => x.label === t.label);
      return tab ? [tab.ref] : [];
    })
  );
  try {
    return { root: normalize(fromRaw(raw, perLeaf)) };
  } catch {
    // VS Code's groups and tab groups disagree right now. Skip this save.
    return undefined;
  }
}

async function saveLayout(): Promise<void> {
  // Pending closes mean the layout is mid-change, so an empty group could be saved by mistake.
  const unsettled = () => !session || !ready || shuttingDown || renaming || gone || pendingHide.size > 0;
  if (unsettled()) {
    return;
  }
  const name = session;
  const current = await currentLayout();
  // Asking VS Code takes a moment, longer over SSH, and things may have changed meanwhile.
  if (!current || unsettled() || !name || session !== name) {
    return;
  }
  // An editor tab goes before VS Code says its terminal closed. Give that a moment to arrive.
  if (leaves(current.root).flatMap((g) => g.windows ?? []).length < tabs.size) {
    missingSince ||= Date.now();
    if (Date.now() - missingSince < 5000) {
      return;
    }
  } else {
    missingSince = 0;
  }
  const key = JSON.stringify([current.root, hidden, server]);
  if (key === lastSaved || savedElsewhere(name)) {
    return;
  }
  lastSaved = key;
  writeSaved({ version: 1, session: name, root: current.root, hidden, server, owner: process.pid, savedAt: new Date().toISOString() });
}

/** With the session open in two VS Code windows, the one in the background leaves the other's layout alone. */
function savedElsewhere(name: string): boolean {
  const owner = readSaved(name)?.owner;
  if (!owner || owner === process.pid || vscode.window.state.focused) {
    return false;
  }
  try {
    process.kill(owner, 0); // only asks whether it is running
    return true;
  } catch {
    return false;
  }
}

/** Opens the windows of the session in their saved places. Hidden windows stay closed. */
async function restore(tmux: Tmux, focus = true): Promise<void> {
  if (!session) {
    return;
  }
  const windows = await tmux.listWindows(session);
  const saved = readSaved(session);
  // Attaching shows every window, including ones whose tabs were closed earlier. A closed tab
  // stays closed only until the next attach, or closing them all would leave nothing to show.
  hidden = [];

  // One that fails, because its window has just closed say, must not stop the rest.
  const open = (w: TmuxWindow, column?: number) => openTab(tmux, w, column, focus).catch(() => undefined);

  if (!saved) {
    for (const w of windows) {
      await open(w);
    }
    return;
  }

  // Only a fresh start gets the saved sizes. Re-attaching keeps whatever is on screen.
  if (tabs.size === 0) {
    try {
      await vscode.commands.executeCommand('vscode.setEditorLayout', toEditorLayout(saved.root));
    } catch {
      // Could not apply the saved sizes. The windows still open, in whatever groups exist.
    }
  }

  const placed = new Set<string>();
  const groups = leaves(saved.root);
  const found = resolveWindows(groups.flatMap((g) => g.windows ?? []), windows, !saved.server || saved.server === server);
  for (let i = 0; i < groups.length; i++) {
    for (const ref of groups[i].windows ?? []) {
      const w = found.get(ref);
      if (w) {
        placed.add(w.id);
        await open(w, i + 1);
      }
    }
  }
  // Windows that are new since the layout was saved open in the active group.
  for (const w of windows) {
    if (!placed.has(w.id)) {
      await open(w);
    }
  }
}

async function attach(named?: unknown): Promise<void> {
  const tmux = makeTmux();
  let pick: string | undefined;
  if (typeof named === 'string') {
    pick = named; // Passed by the VS Code tests. The palette passes nothing.
  } else {
    const names = await tmux.userSessions();
    if (names.length === 0) {
      vscode.window.showWarningMessage('tmux Tabs: no tmux session is running. Start one with `tmux new -s <name>`.');
      return;
    }
    pick = await vscode.window.showQuickPick(names, { placeHolder: 'Attach to which tmux session?' });
    if (!pick) {
      return;
    }
  }
  const name = pick;
  await locked(async () => {
    await tmux.listWindows(name); // fails here, before anything changes, if the session has ended
    if (session && session !== name) {
      await detach();
    }
    session = name;
    ready = false;
    try {
      const now = await tmux.server();
      if (now !== server) {
        forget();
        server = now;
      }
      await tmux.cleanupViews(new Set([...tabs.values()].map((t) => t.view)));
      await vscode.commands.executeCommand('setContext', 'tmuxtabs.attached', true);
      await restore(tmux);
    } finally {
      ready = true;
      gone = false;
    }
    lastSaved = '';
    await saveLayout();
  });
}

/** tmux has restarted: the old tabs are dead, and its window ids now mean other windows. */
function forget(): void {
  const old = [...tabs.values()];
  tabs.clear();
  old.forEach((tab) => tab.terminal.dispose());
  for (const known of [pendingName, wrongIcon, owners, states, leftover]) {
    known.clear();
  }
  hidden = [];
}

/**
 * The session's windows, or undefined when they can't be had. If the session was ended outside
 * VS Code while tabs were open, its windows would run on unseen and stop with the last tab, so
 * it is started again. If it was renamed, the new name is taken up. `closing` is the view of a
 * tab that has just closed.
 */
async function look(tmux: Tmux, closing?: string): Promise<TmuxWindow[] | undefined> {
  try {
    if ((await tmux.server()) === server) {
      return await tmux.listWindows(session!);
    }
    gone = true;
  } catch (e) {
    if (!isGone(e) || !session) {
      return undefined; // Some passing trouble. Leave the tabs alone for now.
    }
    gone = true;
    for (const view of [...[...tabs.values()].map((t) => t.view), ...(closing ? [closing] : [])]) {
      const kept = await tmux.keepSession(view, session).catch(() => undefined);
      if (!kept) {
        continue;
      }
      session = kept.name;
      gone = false;
      if (kept.revived) {
        void vscode.window.showWarningMessage(
          `tmux Tabs: session "${kept.name}" was ended outside VS Code, but its windows were still open here, so it was started again. To stop them, use the trash icon in the panel.`
        );
      }
      return tmux.listWindows(kept.name).catch(() => undefined);
    }
  }
  return undefined;
}

/** After the session was gone: if it is running again, opens its windows where they were. */
async function comeBack(tmux: Tmux): Promise<void> {
  let now: string;
  try {
    now = await tmux.server();
    await tmux.listWindows(session!);
  } catch {
    return; // still gone
  }
  if (now !== server) {
    forget();
    server = now;
  }
  if (tabs.size === 0) {
    ready = false;
    try {
      await behind(() => restore(tmux, false));
    } finally {
      ready = true;
    }
  }
  gone = false;
}

async function newWindow(): Promise<void> {
  if (!session) {
    await attach();
    return;
  }
  await locked(async () => {
    if (!session) {
      return;
    }
    const tmux = makeTmux();
    // With no folder open, tmux would start the shell in "/", so fall back to the home folder.
    const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
    // Name it after the shell from the start, or the tab reads "tmux" for a moment.
    const id = await tmux.newWindow(session, path.basename(process.env.SHELL || 'zsh'), cwd);
    // Naming a window turns tmux's automatic renaming off. Turn it back on.
    await tmux.run(['set-option', '-w', '-t', id, 'automatic-rename', 'on']);
    const created = (await tmux.listWindows(session)).find((w) => w.id === id);
    if (created) {
      await openTab(tmux, created);
      // The first show can land before the terminal is ready to take the keyboard.
      await pause(300);
      tabs.get(id)?.terminal.show(false);
      await saveLayout();
    }
  });
}

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits up to half a second for VS Code to catch up. */
async function until(done: () => boolean): Promise<void> {
  for (let i = 0; i < 20 && !done(); i++) {
    await pause(25);
  }
}

/**
 * Renames the tab of one window. VS Code can only rename the active terminal, so this shows it
 * first and then puts back the tab that was in front. If something other than our terminal is in
 * front (a file, say), it waits for a later pass so that it is never covered up.
 */
async function renameTab(id: string, label: string): Promise<void> {
  const tab = tabs.get(id);
  if (!tab) {
    return;
  }
  // VS Code can leave a terminal tab's label empty until the tab has been looked at.
  const holding = (label: string) => vscode.window.tabGroups.all.find((g) => g.tabs.some((t) => t.label === label));
  const group = holding(tab.label) ?? holding('');
  const front = group?.tabs.find((t) => t.isActive);
  if (!group || !front) {
    return;
  }
  const previous = front.label === tab.label ? undefined : [...tabs.values()].find((x) => x.label === front.label);
  if (front.label !== tab.label && !previous) {
    return;
  }
  const hadFocus = group.isActive;
  renaming = true;
  try {
    // Showing a tab that is already current can take the keyboard away from it, so don't.
    if (previous || vscode.window.activeTerminal !== tab.terminal) {
      tab.terminal.show(true);
    }
    await until(() => vscode.window.activeTerminal === tab.terminal);
    // Never run the command unless the right terminal is active, or another one gets this name.
    if (vscode.window.activeTerminal === tab.terminal) {
      await vscode.commands.executeCommand('workbench.action.terminal.renameWithArg', { name: label });
      // Take the new name only once it shows, so a rename that did not happen is tried again.
      await until(() => tab.terminal.name === label);
      tab.label = tab.terminal.name;
      await pause(100);
    }
    previous?.terminal.show(!hadFocus);
  } finally {
    renaming = false;
  }
}

/**
 * Keeps tabs in step with tmux. A window killed outside VS Code loses its tab. A window
 * created outside VS Code gets one. Windows the user closed stay hidden until "Show hidden window".
 */
function syncWindows(): Promise<void> {
  return locked(async () => {
    if (!session || !ready || shuttingDown) {
      return;
    }
    const tmux = makeTmux();
    const windows = await look(tmux);
    if (gone) {
      return comeBack(tmux);
    }
    if (!windows) {
      return;
    }
    const live = new Set(windows.map((w) => w.id));

    for (const [id, tab] of tabs) {
      if (!live.has(id)) {
        tabs.delete(id);
        tab.terminal.dispose();
        await tmux.killView(tab.view).catch(() => undefined);
      }
    }
    hidden = hidden.filter((h) => live.has(h.id));

    // tmux keeps each view on its own window (see createView). This catches any that got away.
    const showing = await tmux.currentWindows().catch(() => new Map<string, string>());
    for (const [id, tab] of tabs) {
      const now = showing.get(tab.view);
      if (now && now !== id) {
        await tmux.selectWindow(tab.view, id).catch(() => undefined);
      }
    }

    await behind(async () => {
      for (const w of windows) {
        const known = tabs.has(w.id) || pendingHide.has(w.id) || hidden.some((h) => h.id === w.id);
        if (!known) {
          await openTab(tmux, w, undefined, false).catch(() => undefined); // it may have closed since
        }
      }
    });
    for (const w of windows) {
      const tab = tabs.get(w.id);
      if (tab) {
        tab.ref.name = w.name; // restore finds windows by name after a tmux restart
        tab.label = tab.terminal.name || tab.label; // a slow rename, or one made with VS Code's own command
        const label = labelFor(w);
        if (tab.label === label) {
          pendingName.delete(w.id);
        } else if (w.custom || pendingName.get(w.id) === label) {
          await renameTab(w.id, label);
        } else {
          pendingName.set(w.id, label);
        }
        if (tab.tool === toolOf(w.command)) {
          wrongIcon.delete(w.id);
        } else if (wrongIcon.has(w.id)) {
          await replaceTab(tmux, w);
        } else {
          wrongIcon.add(w.id);
        }
      }
    }
    await updateStates(tmux, windows);
    await saveLayout();
  });
}

async function killWindow(): Promise<void> {
  if (!session) {
    return;
  }
  const open = [...tabs.entries()];
  if (open.length === 0) {
    vscode.window.showInformationMessage('tmux Tabs: no open window to kill.');
    return;
  }
  const pick = await vscode.window.showQuickPick(
    open.map(([id, tab]) => ({ label: tab.label, id })),
    { placeHolder: 'Kill which window? This stops everything running in it.' }
  );
  if (!pick) {
    return;
  }
  await confirmKill(pick.id, pick.label);
}

/** Kills a window after asking, unless tmux restarted meanwhile: the id would then be another window's. */
async function confirmKill(id: string, name: string): Promise<void> {
  const tmux = makeTmux();
  const asked = server || (await tmux.server());
  const answer = await vscode.window.showWarningMessage(
    `Kill tmux window "${name}"? Anything running in it will stop.`,
    { modal: true },
    'Kill'
  );
  if (answer !== 'Kill') {
    return;
  }
  if ((await tmux.server()) === asked) {
    await tmux.killWindow(id);
  } else {
    void vscode.window.showWarningMessage('tmux Tabs: tmux has restarted since. Nothing was killed.');
  }
  await syncWindows();
}

type TabContext = { groupId?: number; editorIndex?: number };

/**
 * The window whose tab was right-clicked. VS Code gives the terminal's number and the tab's
 * position, but not its group. When the window we have for that number is at that position, that is it.
 * Otherwise use VS Code's own "pin" command, which does act on exactly the clicked tab: pin it, see
 * which tab became pinned, and unpin it again. That leaves the tab first in its group.
 */
async function clickedTab(resource?: vscode.Uri, context?: TabContext): Promise<[string, Tab] | 'other' | undefined> {
  // Without a position, "pin" would act on whatever tab is current: the wrong one.
  if (context?.editorIndex === undefined) {
    return undefined;
  }
  const at = context.editorIndex;
  const id = resource?.scheme === 'vscode-terminal' ? owners.get(Number(resource.path.split('/').pop())) : undefined;
  const tab = id && tabs.get(id);
  const there = vscode.window.tabGroups.all.flatMap((g) => g.tabs[at]?.label ?? []);
  if (id && tab && there.includes(tab.label)) {
    return [id, tab];
  }
  if (![...tabs.values()].some((t) => there.includes(t.label))) {
    return 'other';
  }
  if (there.length === 1) {
    return [...tabs.entries()].find(([, t]) => t.label === there[0]); // only one group is that long
  }
  const pinned = () => vscode.window.tabGroups.all.flatMap((g) => g.tabs.filter((t) => t.isPinned));
  const before = new Set(pinned().map((t) => t.label));
  renaming = true; // hold the layout save while the tab is moved about
  try {
    await vscode.commands.executeCommand('workbench.action.pinEditor', resource, context);
    let now: vscode.Tab | undefined;
    for (let i = 0; i < 20 && !now; i++) {
      await pause(25);
      now = pinned().find((t) => !before.has(t.label));
    }
    if (!now) {
      return undefined; // it was pinned already, or nothing happened
    }
    const editorIndex = now.group.tabs.indexOf(now);
    await vscode.commands.executeCommand('workbench.action.unpinEditor', resource, { ...context, editorIndex });
    const label = now.label;
    return [...tabs.entries()].find(([, tab]) => tab.label === label) ?? 'other';
  } finally {
    renaming = false;
  }
}

function notMatched(found: 'other' | undefined): void {
  const why = found === 'other' ? "that isn't a tmux tab" : "couldn't tell which tmux window that tab is";
  vscode.window.showInformationMessage(`tmux Tabs: ${why}. Nothing was closed.`);
}

/** Right-click "Detach": closes the tab, which hides the window and leaves it running. */
async function tabDetach(resource?: vscode.Uri, context?: TabContext): Promise<void> {
  const found = await locked(() => clickedTab(resource, context));
  if (!found || found === 'other') {
    return notMatched(found);
  }
  found[1].terminal.dispose();
}

/** Right-click "Kill window", after confirming. */
async function tabKill(resource?: vscode.Uri, context?: TabContext): Promise<void> {
  const found = await locked(() => clickedTab(resource, context));
  if (!found || found === 'other') {
    return notMatched(found);
  }
  const [id, tab] = found;
  await confirmKill(id, tab.label);
}

async function askName(windowId: string): Promise<void> {
  const tmux = makeTmux();
  const current = session ? (await tmux.listWindows(session)).find((w) => w.id === windowId) : undefined;
  const value = await vscode.window.showInputBox({
    prompt: 'Tab name (leave empty to go back to automatic names)',
    value: current ? windowName(current) : '',
  });
  if (value !== undefined) {
    await tmux.setName(windowId, value);
    await syncWindows();
  }
}

/** Right-click "Rename". */
async function tabRename(resource?: vscode.Uri, context?: TabContext): Promise<void> {
  const found = await locked(() => clickedTab(resource, context));
  if (!found || found === 'other') {
    return notMatched(found);
  }
  await askName(found[0]);
}

/** The panel's pencil button. */
async function treeRename(node?: Node): Promise<void> {
  if (node?.kind === 'window') {
    await askName(node.window.id);
  }
}

/** Closes every tab and leaves the session. The layout is saved first, so attaching again restores it. */
function detachAll(): Promise<void> {
  return locked(detach);
}

/** Call it only inside `locked`. */
async function detach(): Promise<void> {
  if (!session) {
    return;
  }
  const tmux = makeTmux();
  await look(tmux); // keeps a session that was ended elsewhere from stopping with its last tab
  await saveLayout();
  ready = false;
  session = undefined;
  gone = false;
  server = '';
  for (const [id, tab] of [...tabs.entries()]) {
    tabs.delete(id);
    tab.terminal.dispose();
    await tmux.killView(tab.view).catch(() => undefined);
  }
  pendingName.clear();
  wrongIcon.clear();
  await vscode.commands.executeCommand('setContext', 'tmuxtabs.attached', false);
}

/** Creates a session named after the open folder, or attaches to it if it is already running. */
async function newSession(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  // tmux does not allow "." or ":" in a session name.
  const name = (folder ? path.basename(folder) : 'home').replace(/[.:\s]+/g, '-');
  const tmux = makeTmux();
  if (!(await tmux.userSessions()).includes(name)) {
    const shell = path.basename(process.env.SHELL || 'zsh');
    await tmux.run(['new-session', '-d', '-s', name, '-n', shell, '-c', folder ?? os.homedir()]);
    await tmux.run(['set-option', '-w', '-t', `=${name}:`, 'automatic-rename', 'on']);
  }
  await attach(name);
}

type Node =
  | { kind: 'session'; name: string }
  | { kind: 'window'; session: string; window: TmuxWindow };

/** The left-rail panel: every session and its windows. */
class SessionTree implements vscode.TreeDataProvider<Node> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private last = '';

  async getChildren(node?: Node): Promise<Node[]> {
    const tmux = makeTmux();
    if (!node) {
      return (await tmux.userSessions()).map((name) => ({ kind: 'session', name }));
    }
    if (node.kind !== 'session') {
      return [];
    }
    return (await tmux.listWindows(node.name)).map((window) => ({ kind: 'window', session: node.name, window }));
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === 'window') {
      const w = node.window;
      const item = new vscode.TreeItem(windowName(w));
      item.id = `window:${node.session}:${w.id}`;
      item.iconPath = tabIcon(toolOf(w.command)) as vscode.TreeItem['iconPath'];
      const doing = toolOf(w.command) !== '' || w.panes > 1 ? MARKS[w.state ?? '']?.[2] : undefined;
      item.description = [node.session === session && !tabs.has(w.id) ? 'closed' : '', doing ?? ''].filter(Boolean).join(', ') || undefined;
      item.contextValue = 'window';
      item.command = { command: 'tmuxtabs.showWindow', title: 'Show', arguments: [w.id, node.session] };
      return item;
    }
    const attached = node.name === session;
    const item = new vscode.TreeItem(
      node.name,
      attached ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed
    );
    // A different id once attached, so it opens expanded.
    item.id = `${attached ? 'attached' : 'session'}:${node.name}`;
    item.iconPath = new vscode.ThemeIcon('terminal', attached ? new vscode.ThemeColor('terminal.ansiGreen') : undefined);
    item.description = attached ? 'attached' : 'click to attach';
    item.contextValue = attached ? 'attached' : 'session';
    if (!attached) {
      item.command = { command: 'tmuxtabs.attach', title: 'Attach', arguments: [node.name] };
    }
    return item;
  }

  refresh(): void {
    this.changed.fire();
  }

  /** Redraws only when something shown has changed. */
  async poll(): Promise<void> {
    const tmux = makeTmux();
    const all = [];
    for (const name of await tmux.userSessions()) {
      const windows = await tmux.listWindows(name);
      all.push([name, windows.map((w) => [w.id, windowName(w), toolOf(w.command), tabs.has(w.id), w.state])]);
    }
    const now = JSON.stringify([session, all]);
    if (now !== this.last) {
      this.last = now;
      this.refresh();
    }
  }
}

/** Brings a window's tab to the front, opening it again if it was closed. */
async function showWindow(id: string, of?: string): Promise<void> {
  if (of && of !== session) {
    await attach(of);
  }
  const open = tabs.get(id);
  if (open) {
    open.terminal.show(false);
    return;
  }
  if (!session) {
    return;
  }
  await locked(async () => {
    if (!session) {
      return;
    }
    const tmux = makeTmux();
    const w = (await tmux.listWindows(session)).find((x) => x.id === id);
    if (w) {
      hidden = hidden.filter((h) => h.id !== id);
      await openTab(tmux, w);
      await saveLayout();
    }
  });
}

/** The panel's trash button, after confirming. */
async function treeKill(node?: Node): Promise<void> {
  if (!node) {
    return;
  }
  if (node.kind === 'window') {
    return confirmKill(node.window.id, windowName(node.window));
  }
  const tmux = makeTmux();
  const windows = await tmux.listWindows(node.name);
  const question = `Kill the whole tmux session "${node.name}"? Its ${windows.length} window(s) and everything running in them will stop: ${windows.map(windowName).join(', ')}`;
  if ((await vscode.window.showWarningMessage(question, { modal: true }, 'Kill')) !== 'Kill') {
    return;
  }
  if (node.name === session) {
    await detachAll();
  }
  await tmux.killSession(node.name);
}

/** Turns each pane of the active window into its own window, so VS Code can arrange them as tabs. */
async function splitPanes(): Promise<void> {
  const active = vscode.window.activeTerminal;
  const entry = [...tabs.values()].find((t) => t.terminal === active);
  if (!entry) {
    vscode.window.showInformationMessage('tmux Tabs: focus a window tab first.');
    return;
  }
  const tmux = makeTmux();
  const panes = await tmux.listPanes(entry.ref.id);
  for (const pane of panes.slice(1)) {
    await tmux.breakPane(pane);
  }
  await syncWindows();
}

async function showHidden(): Promise<void> {
  if (!session) {
    vscode.window.showInformationMessage('tmux Tabs: attach to a session first.');
    return;
  }
  const tmux = makeTmux();
  const windows = await tmux.listWindows(session);
  const closed = windows.filter((w) => !tabs.has(w.id) && hidden.some((h) => h.id === w.id));
  if (closed.length === 0) {
    vscode.window.showInformationMessage('tmux Tabs: no hidden windows.');
    return;
  }
  const pick = await vscode.window.showQuickPick(
    closed.map((w) => ({ label: windowName(w), w })),
    { placeHolder: 'Show which hidden window?' }
  );
  if (!pick) {
    return;
  }
  await showWindow(pick.w.id);
}

export function activate(context: vscode.ExtensionContext): { tree: vscode.TreeDataProvider<Node>; badges: vscode.FileDecorationProvider; owners: Map<number, string> } {
  iconDirs = { media: vscode.Uri.joinPath(context.extensionUri, 'media'), storage: context.globalStorageUri };
  context.subscriptions.push(
    vscode.commands.registerCommand('tmuxtabs.attach', attach),
    vscode.commands.registerCommand('tmuxtabs.newSession', newSession),
    vscode.commands.registerCommand('tmuxtabs.showWindow', showWindow),
    vscode.commands.registerCommand('tmuxtabs.treeKill', treeKill),
    vscode.commands.registerCommand('tmuxtabs.tabDetach', tabDetach),
    vscode.commands.registerCommand('tmuxtabs.tabKill', tabKill),
    vscode.commands.registerCommand('tmuxtabs.tabRename', tabRename),
    vscode.commands.registerCommand('tmuxtabs.treeRename', treeRename),
    vscode.window.registerFileDecorationProvider(badges),
    vscode.commands.registerCommand('tmuxtabs.newWindow', newWindow),
    vscode.commands.registerCommand('tmuxtabs.showHidden', showHidden),
    vscode.commands.registerCommand('tmuxtabs.killWindow', killWindow),
    vscode.commands.registerCommand('tmuxtabs.detachAll', detachAll),
    vscode.commands.registerCommand('tmuxtabs.splitPanes', splitPanes),
    vscode.window.tabGroups.onDidChangeTabGroups(() => void saveLayout()),
    vscode.window.tabGroups.onDidChangeTabs(() => void saveLayout()),
    vscode.window.onDidCloseTerminal((closed) => {
      for (const [id, tab] of tabs) {
        if (tab.terminal !== closed) {
          continue;
        }
        tabs.delete(id);
        if (shuttingDown) {
          return;
        }
        // A reload closes every terminal first, then stops this host within moments.
        // Wait before counting this as the user hiding the window: if the host stops
        // first, the timer never fires and nothing is hidden.
        const [of, on] = [session, server];
        const timer = setTimeout(() => void locked(async () => {
          const tmux = makeTmux();
          // The tab also closes when its window ends or tmux stops. Neither is the user hiding it.
          const windows = of && of === session && on === server ? await look(tmux, tab.view) : [];
          if (pendingHide.get(id) === timer) {
            pendingHide.delete(id);
          }
          // Closing a tab only detaches. The window keeps running and goes to the hidden list.
          const running = windows ? windows.some((w) => w.id === id) : !gone;
          if (running && !tabs.has(id)) {
            hidden = [...hidden.filter((h) => h.id !== id), tab.ref];
          }
          await tmux.killView(tab.view).catch(() => undefined);
          await saveLayout();
        }).catch(() => undefined), HIDE_DELAY_MS);
        pendingHide.set(id, timer);
      }
    }),
    // Sizes change without any tab event, so check the layout every few seconds.
    { dispose: () => clearInterval(timer) }
  );
  const tree = new SessionTree();
  const view = vscode.window.createTreeView('tmuxtabs.sessions', { treeDataProvider: tree });
  const treeTimer = setInterval(() => {
    if (view.visible) {
      void tree.poll().catch(() => undefined);
    }
  }, 2000);
  context.subscriptions.push(view, { dispose: () => clearInterval(treeTimer) });
  const timer = setInterval(() => void saveLayout(), 3000);
  const syncTimer = setInterval(() => {
    if (busy === 0) {
      void syncWindows().catch(() => undefined);
    }
  }, 2000);
  context.subscriptions.push({ dispose: () => clearInterval(syncTimer) });
  return { tree, badges, owners };
}

export async function deactivate(): Promise<void> {
  // No save here: by now VS Code may have closed the terminals, and an empty layout
  // must never overwrite the file. The file already holds the last good state (saved on every change and every 3 seconds).
  shuttingDown = true;
  for (const timer of pendingHide.values()) {
    clearTimeout(timer);
  }
  pendingHide.clear();
  // Close our remaining terminals. VS Code keeps terminal processes alive across a reload,
  // and an unknown leftover would duplicate every tab on attach.
  // Closing an attach client does not touch the tmux window, which keeps running.
  const tmux = makeTmux();
  if (tabs.size > 0) {
    await look(tmux); // keeps a session that was ended elsewhere from stopping with its last tab
  }
  for (const tab of tabs.values()) {
    tab.terminal.dispose();
    await tmux.killView(tab.view).catch(() => undefined);
  }
  tabs.clear();
}
