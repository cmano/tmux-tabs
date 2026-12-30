import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { DropView } from './drop';
import { FileStore } from './files';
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
  prune,
  resolveWindows,
  toEditorLayout,
  toolOf, codexState, isShell, stateOf,
  count,
  describe,
  sessionFor,
  tildePath,
  typedName,
  uniqueLabel,
  windowName,
} from './layout';

interface Tab {
  label: string; // the terminal's name, which is how a tab is matched
  terminal: vscode.Terminal;
  view: string;
  ref: WindowRef;
  icon: string; // which icon the tab has, see iconKey
  given: Set<string>; // every name we have given the terminal, to tell one the user typed
}

/** Open tabs, keyed by tmux window id (e.g. "@3"). */
const tabs = new Map<string, Tab>();
/** Windows whose icon looked wrong on the last pass. A tab is replaced only after two in a row. */
const wrongIcon = new Set<string>();
/** New names seen on the last pass. A tab is renamed only after the same name twice, so a quick command does not rename it. */
const pendingName = new Map<string, string>();
/** Windows the user closed. They stay in tmux and come back with "Reopen closed tab". */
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
/** How many windows the session had when last seen, to tell tmux stopping from the last window ending. */
let lastCount = 0;
/** The project folder the session was made for, if known. */
let sessionFolder = '';
/** Terminals this extension opened. A tab made by VS Code's own split has our settings but isn't here. */
const made = new WeakSet<vscode.Terminal>();
/** Set on activation. The session this workspace was attached to, and the hints already shown. */
let memory: { workspace: vscode.Memento; everywhere: vscode.Memento };
/** The panel. Set on activation. */
let panel: { tree: SessionTree; view: vscode.TreeView<Node> } | undefined;
/** There is no tmux to run. */
let missing = false;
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
const pendingHide = new Map<string, { timer: NodeJS.Timeout; view: string }>();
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
function stateDir(): string {
  // TMUXTABS_STATE_DIR lets the VS Code tests keep their files out of ~/.tmuxtabs.
  return process.env.TMUXTABS_STATE_DIR || path.join(os.homedir(), '.tmuxtabs');
}

function layoutPath(name: string): string {
  return path.join(stateDir(), `${name.replace(/[^A-Za-z0-9_.-]/g, '_')}.json`);
}

/** Killed from the panel, a session starts afresh next time, and a reload doesn't look for it. */
async function forgetSession(name: string): Promise<void> {
  try {
    fs.unlinkSync(layoutPath(name));
  } catch {
    // It never had a saved layout.
  }
  if (memory.workspace.get('session') === name) {
    await memory.workspace.update('session', undefined);
  }
}

/** Shows a message once ever, in any window. */
async function hintOnce(key: string, text: string): Promise<void> {
  if (!memory.everywhere.get(key)) {
    await memory.everywhere.update(key, true);
    void vscode.window.showInformationMessage(text);
  }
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

/**
 * In light themes VS Code's file icons cover any picture we give a tab, so tabs get a built-in
 * icon there, which does show. High contrast light is not affected.
 */
function lightTheme(): boolean {
  return vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Light;
}

/** Tells one tab icon from another, so a tab with the wrong one can be found. */
function iconKey(tool: string): string {
  return lightTheme() ? 'light' : tool;
}

function tabIcon(tool: string): vscode.TerminalOptions['iconPath'] {
  return lightTheme() ? new vscode.ThemeIcon('terminal', new vscode.ThemeColor('terminal.ansiGreen')) : artwork(tool);
}

function artwork(tool: string): vscode.Uri | { light: vscode.Uri; dark: vscode.Uri } {
  const media = (name: string) => vscode.Uri.joinPath(iconDirs.media, name);
  if (tool === 'claude') {
    return claudeIcon() ?? media('claude-fallback.svg');
  }
  const name = tool || 'shell';
  return { light: media(`${name}-light.svg`), dark: media(`${name}-dark.svg`) };
}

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
  working: ['\u25cf', 'charts.blue', 'Working'],
  waiting: ['!', 'list.warningForeground', 'Waiting for you'],
  done: ['\u2713', 'charts.green', 'Finished'],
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

/** Takes in what the AI tool is doing in each window. A finished mark goes once you are looking at the tab. */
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

/** Creates a terminal tab on a new view of window `w`. */
async function makeTab(tmux: Tmux, w: TmuxWindow, viewColumn?: number, preserveFocus = false): Promise<Tab> {
  // A view name unique to this process, so it never collides with an old view.
  const view = `tmuxtabs-${process.pid}-${++counter}`;
  await tmux.createView(session!, view, w.id);

  const label = labelFor(w);
  const tool = toolOf(w.command);
  const icon = iconKey(tool);
  const terminal = vscode.window.createTerminal({
    name: label,
    iconPath: tabIcon(tool),
    // Don't let VS Code bring the terminal back after a reload: it would be a leftover nothing tracks.
    isTransient: true,
    shellPath: tmux.binary,
    shellArgs: tmux.attachArgs(view),
    cwd: vscode.workspace.workspaceFolders?.[0]?.uri,
    // The pane's real number: ViewColumn.Active means "not a locked pane", and VS Code locks panes
    // that hold terminals once there are two, so tabs would open elsewhere or in new panes.
    location: { viewColumn: viewColumn ?? vscode.window.tabGroups.activeTabGroup.viewColumn, preserveFocus },
  });
  made.add(terminal);
  return { label, terminal, view, ref: { id: w.id, name: w.name }, icon, given: new Set([label]) };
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
  updateActive();
}

const FOCUS_PANE = ['First', 'Second', 'Third', 'Fourth', 'Fifth', 'Sixth', 'Seventh', 'Eighth'];

/**
 * Opens tabs behind the one in front, which keeps the keyboard. VS Code always puts a new terminal
 * in front, so this brings back what was covered: once, at the end, or the tabs would come out in
 * reverse order.
 * `rearranges`: opening may itself make another pane active, so going back there is not undoing the user's own move.
 */
async function behind(open: () => Promise<void>, rearranges = false): Promise<void> {
  // By number and content, because VS Code makes new objects for them when the panes are rearranged.
  const pane = (column: number) => vscode.window.tabGroups.all.find((g) => g.viewColumn === column);
  const same = (a: vscode.Tab | undefined, b: vscode.Tab | undefined) =>
    a === b ||
    (a?.input instanceof vscode.TabInputText && b?.input instanceof vscode.TabInputText
      ? a.input.uri.toString() === b.input.uri.toString()
      : a?.label === b?.label && a?.input instanceof vscode.TabInputTerminal === b?.input instanceof vscode.TabInputTerminal);
  const { viewColumn: column, activeTab: front } = vscode.window.tabGroups.activeTabGroup;
  const opened = tabs.size;
  const others = vscode.window.tabGroups.all.filter((g) => g.viewColumn !== column).map((g) => ({ column: g.viewColumn, front: g.activeTab }));
  await open();
  if (tabs.size === opened) {
    return;
  }
  // In the other panes only a file can be brought back without taking the keyboard.
  for (const { column: viewColumn, front: file } of others) {
    const now = pane(viewColumn);
    if (file?.input instanceof vscode.TabInputText && now && !same(now.activeTab, file) && now.tabs.some((t) => same(t, file))) {
      const options = { viewColumn, preserveFocus: true, preview: file.isPreview };
      await Promise.resolve(vscode.window.showTextDocument(file.input.uri, options)).catch(() => undefined);
    }
  }
  await until(() => front === undefined || !same(pane(column)?.activeTab, front));
  if (rearranges && front && !pane(column)?.isActive && FOCUS_PANE[column - 1]) {
    await vscode.commands.executeCommand(`workbench.action.focus${FOCUS_PANE[column - 1]}EditorGroup`);
    await until(() => pane(column)?.isActive === true);
  }
  const group = pane(column);
  const index = front && group?.isActive && !same(group.activeTab, front) ? group.tabs.findIndex((t) => same(t, front)) : -1;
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

  const panes = () => [...vscode.window.tabGroups.all].sort((a, b) => a.viewColumn - b.viewColumn);
  const close = async (empty: vscode.TabGroup[]) => {
    if (empty.length > 0) {
      await Promise.resolve(vscode.window.tabGroups.close(empty, true)).catch(() => undefined);
    }
  };

  if (!saved) {
    if (panes().every((g) => g.tabs.length === 0)) {
      await close(panes().slice(1)); // left over from tabs that are gone
    }
    const column = vscode.window.tabGroups.activeTabGroup.viewColumn;
    for (const w of windows) {
      await open(w, column);
    }
    return;
  }

  const placed = new Set<string>();
  const groups = leaves(saved.root);
  const found = resolveWindows(groups.flatMap((g) => g.windows ?? []), windows, !saved.server || saved.server === server);
  let columns: (number | undefined)[] = groups.map((_, i) => i + 1);

  // Only a fresh start gets the saved sizes. Re-attaching keeps whatever is on screen. So do more
  // panes in use than were saved: VS Code would merge the extra ones into the last.
  const here = panes();
  if (tabs.size === 0 && here.slice(groups.length).every((g) => g.tabs.length === 0)) {
    // A pane whose windows have all gone is left out, unless something of the user's is in it.
    const keep = groups.map((g, i) => (g.windows ?? []).some((ref) => found.has(ref)) || (here[i]?.tabs.length ?? 0) > 0);
    const pruned = prune(saved.root, keep);
    columns = pruned.columns;
    try {
      await close(here.filter((g, i) => g.tabs.length === 0 && !keep[i]));
      await vscode.commands.executeCommand('vscode.setEditorLayout', toEditorLayout(pruned.root));
    } catch {
      // Could not apply the saved sizes. The windows still open, in whatever groups exist.
    }
  }

  for (let i = 0; i < groups.length; i++) {
    for (const ref of groups[i].windows ?? []) {
      const w = found.get(ref);
      if (w) {
        placed.add(w.id);
        await open(w, columns[i]);
      }
    }
  }
  // Windows that are new since the layout was saved open in the active group.
  const column = vscode.window.tabGroups.activeTabGroup.viewColumn;
  for (const w of windows) {
    if (!placed.has(w.id)) {
      await open(w, column);
    }
  }
}

async function attach(named?: unknown): Promise<void> {
  const tmux = makeTmux();
  let pick: string | undefined;
  const node = named as Node | undefined;
  if (typeof named === 'string') {
    pick = named; // Passed by the panel. The palette passes nothing.
  } else if (node?.kind === 'session') {
    pick = node.name; // the row's menu
  } else {
    const names = await tmux.userSessions();
    if (names.length === 0) {
      return offerSession('no tmux session is running.');
    }
    pick = await vscode.window.showQuickPick(names, { placeHolder: 'Attach to which tmux session?' });
    if (!pick) {
      return;
    }
  }
  await attachTo(tmux, pick);
}

/** Says there is no session, with a button to start one. */
function offerSession(why: string): void {
  const start = 'New session';
  void vscode.window.showInformationMessage(`tmux Tabs: ${why}`, start).then((answer) => {
    if (answer === start) {
      void vscode.commands.executeCommand('tmuxtabs.newSession');
    }
  });
}

/**
 * After a reload, goes back to the session this workspace was attached to, if it is still running.
 * It never starts one, and leaves the keyboard where it is.
 */
async function reattach(): Promise<void> {
  const name = memory.workspace.get<string>('session');
  const tmux = makeTmux();
  if (name && !session && (await tmux.userSessions()).includes(name)) {
    await attachTo(tmux, name, false);
  }
}

/** Without `focus` it does nothing if a session has been attached meanwhile. */
async function attachTo(tmux: Tmux, name: string, focus = true): Promise<void> {
  await locked(async () => {
    if (!focus && session) {
      return;
    }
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
      await (focus ? restore(tmux) : behind(() => restore(tmux, false), true));
    } finally {
      ready = true;
      gone = false;
    }
    lastSaved = '';
    await saveLayout();
    await memory.workspace.update('session', name);
    sessionFolder = (await tmux.sessions()).find((s) => s.name === name)?.folder ?? '';
  });
  updateActive();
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
      const windows = await tmux.listWindows(session!);
      lastCount = windows.length;
      return windows;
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
      if (kept.name !== session) {
        await memory.workspace.update('session', kept.name);
      }
      session = kept.name;
      gone = false;
      if (kept.revived) {
        if (sessionFolder) {
          await tmux.setFolder(kept.name, sessionFolder).catch(() => undefined);
        }
        void vscode.window.showWarningMessage(
          `Restarted "${kept.name}": it was ended outside VS Code, but its windows were still open here. To stop it, use the trash icon in the panel.`
        );
      }
      return tmux.listWindows(kept.name).catch(() => undefined);
    }
  }
  // The last window ending also ends the session. That needs no message.
  if (lastCount > 1 && !shuttingDown) {
    void vscode.window.showWarningMessage(`tmux Tabs: tmux session "${session}" has stopped, so its tabs are closed.`);
  }
  lastCount = 0;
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
      await behind(() => restore(tmux, false), true);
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
    await addWindow(makeTmux());
  });
}

/** Creates a tmux window and opens its tab. Call it only inside `locked`, with a session. */
async function addWindow(tmux: Tmux, viewColumn?: number): Promise<void> {
  // With no folder open, tmux would start the shell in "/", so fall back to the home folder.
  const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
  const name = path.basename(process.env.SHELL || 'zsh');
  const id = await tmux.newWindow(session!, name, cwd, true);
  const created = (await tmux.listWindows(session!)).find((w) => w.id === id);
  if (created) {
    // While the shell starts, tmux can call the window "tmux" or "kernel_task".
    await openTab(tmux, { ...created, name }, viewColumn);
    // The first show can land before the terminal is ready to take the keyboard.
    await pause(300);
    tabs.get(id)?.terminal.show(false);
    await saveLayout();
  }
}

/** Opens a new tmux window in a new pane to the right. */
async function splitRight(): Promise<void> {
  if (!session) {
    return newWindow();
  }
  await locked(async () => {
    if (!session) {
      return;
    }
    const panes = vscode.window.tabGroups.all.length;
    await vscode.commands.executeCommand('workbench.action.newGroupRight');
    await until(() => vscode.window.tabGroups.all.length > panes);
    const group = vscode.window.tabGroups.activeTabGroup;
    try {
      await addWindow(makeTmux(), group.viewColumn);
    } finally {
      if (group.tabs.length === 0 && vscode.window.tabGroups.all.length > panes) {
        await vscode.window.tabGroups.close(group);
      }
    }
  });
}

/**
 * VS Code's own split button opens a second terminal on the same view, so typing would show in both.
 * Puts a new tmux window there instead.
 */
async function replaceCopy(copy: vscode.Terminal): Promise<void> {
  const args = (copy.creationOptions as vscode.TerminalOptions).shellArgs;
  const isCopy = () => !made.has(copy) && Array.isArray(args) && [...tabs.values()].some((t) => args.includes(`=${t.view}`));
  if (!isCopy()) {
    return;
  }
  await locked(async () => {
    if (!session || !isCopy() || copy.exitStatus) {
      return;
    }
    copy.show(false); // so that the pane it is in becomes the active one
    await until(() => vscode.window.activeTerminal === copy);
    if (vscode.window.activeTerminal !== copy) {
      return;
    }
    await pause(100);
    // New before old, so its pane is never emptied and closed by VS Code.
    await addWindow(makeTmux());
    copy.dispose();
  });
}

/** Our tab that is in front in the active pane, if it is one of ours. */
function activeTab(): [string, Tab] | undefined {
  const front = vscode.window.tabGroups.activeTabGroup.activeTab;
  if (!(front?.input instanceof vscode.TabInputTerminal)) {
    return undefined;
  }
  const active = vscode.window.activeTerminal;
  return (
    [...tabs].find(([, t]) => t.label === front.label) ??
    // VS Code can leave a label empty until the tab has been looked at, or be slow to show a new name.
    [...tabs].find(([, t]) => t.terminal === active && (front.label === '' || front.label === active.name))
  );
}

/** For the drop zone: the tab in front now, and a way to put text in it as a paste, without Enter. */
function dropTarget() {
  const front = activeTab();
  if (!front) {
    return undefined;
  }
  const [id, tab] = front;
  return {
    label: tab.label,
    type: async (text: string) => {
      await makeTmux().paste(id, text);
      tabs.get(id)?.terminal.show(false);
    },
  };
}

/** Keeps `tmuxtabs.tabActive`, which our shortcuts depend on, and the panel's marked row up to date. */
let wasActive = false;
function updateActive(): void {
  const now = activeTab() !== undefined;
  if (now !== wasActive) {
    wasActive = now;
    void vscode.commands.executeCommand('setContext', 'tmuxtabs.tabActive', now);
  }
  markRow();
}

/** Marks the active tab's row in the panel, once each time another tab becomes active. */
let marked = '';
function markRow(): void {
  const id = activeTab()?.[0];
  if (!panel?.view.visible || renaming || !id || id === marked) {
    return;
  }
  const row = panel.tree.row(id);
  if (row) {
    marked = id;
    void Promise.resolve(panel.view.reveal(row, { select: true, focus: false })).catch(() => (marked = ''));
  }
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
      tab.given.add(label);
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
 * created outside VS Code gets one. Windows the user closed stay hidden until "Reopen closed tab".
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
        const typed = typedName(tab.label, tab.given, path.basename(tmux.binary));
        if (typed && typed !== windowName(w)) {
          await tmux.setName(w.id, typed); // the user named it in VS Code, so tmux takes that name too
          w.name = w.custom = tab.ref.name = typed;
        }
        const label = labelFor(w);
        if (tab.label === label) {
          pendingName.delete(w.id);
        } else if (w.custom || pendingName.get(w.id) === label) {
          await renameTab(w.id, label);
        } else {
          pendingName.set(w.id, label);
        }
        if (tab.icon === iconKey(toolOf(w.command))) {
          wrongIcon.delete(w.id);
        } else if (wrongIcon.has(w.id)) {
          await replaceTab(tmux, w);
        } else {
          wrongIcon.add(w.id);
        }
      }
    }
    updateActive();
    await updateStates(tmux, windows);
    await saveLayout();
  });
}

async function killWindow(): Promise<void> {
  if (!session) {
    return offerSession('no session is attached, so there is no window to kill.');
  }
  const open = (await makeTmux().listWindows(session)).filter((w) => tabs.has(w.id));
  if (open.length === 0) {
    vscode.window.showInformationMessage('tmux Tabs: no open tab to kill.');
    return;
  }
  const pick = await vscode.window.showQuickPick(
    open.map((w) => ({ label: windowName(w), description: `${w.index} \u00b7 ${tildePath(w.path, os.homedir())}`, w })),
    { placeHolder: 'Kill which window? This stops everything running in it.' }
  );
  if (!pick || !session) {
    return;
  }
  await confirmKill(pick.w, session);
}

/**
 * Asks before stopping anything. VS Code gives the first button to the Enter key and won't let the
 * Cancel it adds be that one, so the first button is a harmless one.
 */
async function sure(question: string, detail?: string): Promise<boolean> {
  return (await vscode.window.showWarningMessage(question, { modal: true, detail }, 'Keep running', 'Kill')) === 'Kill';
}

/** Kills a window after asking, unless tmux restarted meanwhile: the id would then be another window's. */
async function confirmKill(w: TmuxWindow, of: string): Promise<void> {
  const tmux = makeTmux();
  const asked = (of === session && server) || (await tmux.server());
  if (!(await sure(`Kill tmux window "${describe(w, os.homedir())}"? Anything running in it will stop.`))) {
    return;
  }
  if ((await tmux.server().catch(() => '')) !== asked) {
    void vscode.window.showWarningMessage('tmux Tabs: tmux has restarted since. Nothing was killed.');
    return syncWindows();
  }
  await tmux.killWindow(w.id);
  // The last window takes its session with it, so that session was killed from here too.
  if ((await tmux.userSessions()).includes(of)) {
    return syncWindows();
  }
  if (of === session) {
    lastCount = 0;
    await locked(detach);
  }
  await forgetSession(of);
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
  // Every tab of ours has a known number, and this isn't one of them. Pinning would move it for nothing.
  const known = new Set(owners.values());
  if (!id && resource?.scheme === 'vscode-terminal' && [...tabs.keys()].every((x) => known.has(x))) {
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
  const of = session;
  const w = of ? (await makeTmux().listWindows(of)).find((x) => x.id === found[0]) : undefined;
  if (w && of) {
    await confirmKill(w, of);
  }
}

async function askName(windowId: string, of = session): Promise<void> {
  const current = of ? (await makeTmux().listWindows(of)).find((w) => w.id === windowId) : undefined;
  const tmux = makeTmux();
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

/** The panel's pencil button, or F2 on a row. */
async function treeRename(clicked?: Node): Promise<void> {
  const node = clicked ?? (await focusedRow());
  if (node?.kind === 'window') {
    await askName(node.window.id, node.session);
  }
}

/** "Rename tab" in the Command Palette. */
async function renameActive(): Promise<void> {
  const active = activeTab();
  if (!active) {
    vscode.window.showInformationMessage('tmux Tabs: click a tmux tab first.');
    return;
  }
  await askName(active[0]);
}

/**
 * The panel row the keyboard is on. VS Code only tells us which row is selected, and the arrow keys
 * don't select. So toggle that row: whatever changes is the one. Then toggle it back.
 */
async function focusedRow(): Promise<Node | undefined> {
  const view = panel?.view;
  if (!view) {
    return undefined;
  }
  const key = (n: Node) => (n.kind === 'window' ? `${n.session}:${n.window.id}` : n.name);
  const toggle = async () => {
    const was = view.selection;
    await vscode.commands.executeCommand('list.toggleSelection');
    await until(() => view.selection !== was);
    return view.selection;
  };
  const before = view.selection;
  const after = await toggle();
  if (after === before) {
    return undefined;
  }
  await toggle();
  const only = (a: readonly Node[], b: readonly Node[]) => a.filter((n) => !b.some((m) => key(m) === key(n)));
  const changed = [...only(after, before), ...only(before, after)];
  return changed.length === 1 ? changed[0] : undefined;
}

/** Closes every tab and leaves the session. The layout is saved first, so attaching again restores it. */
async function detachAll(): Promise<void> {
  if (!session) {
    vscode.window.showInformationMessage('tmux Tabs: no session is attached.');
    return;
  }
  await locked(detach);
  await memory.workspace.update('session', undefined);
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
  lastCount = 0;
  sessionFolder = '';
  for (const [id, tab] of [...tabs.entries()]) {
    tabs.delete(id);
    tab.terminal.dispose();
    await tmux.killView(tab.view).catch(() => undefined);
  }
  pendingName.clear();
  wrongIcon.clear();
  await vscode.commands.executeCommand('setContext', 'tmuxtabs.attached', false);
}

/** The folder with links followed, as tmux gives it, or '' when it no longer exists. */
function realPath(folder: string): string {
  try {
    return folder && fs.realpathSync(folder);
  } catch {
    return '';
  }
}

/** Creates a session named after the open folder, or attaches to it if it is already running. */
async function newSession(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
  const cwd = folder ?? os.homedir();
  const real = realPath(cwd) || cwd;
  const tmux = makeTmux();
  const running = (await tmux.sessions()).map((s) => ({ ...s, folder: realPath(s.folder), path: realPath(s.path) }));
  const { name, exists, wanted } = sessionFor(real, running, folder ? undefined : 'home');
  if (!exists) {
    const shell = path.basename(process.env.SHELL || 'zsh');
    await tmux.run(['new-session', '-d', '-s', name, '-n', shell, '-c', cwd, ';', 'set-option', '-w', '-t', `=${name}:`, 'automatic-rename', 'on']);
    if (name !== wanted) {
      void vscode.window.showInformationMessage(`tmux Tabs: "${wanted}" belongs to another folder, so this session is called "${name}".`);
    }
  }
  await tmux.setFolder(name, real);
  await attachTo(tmux, name);
}

type Node =
  | { kind: 'session'; name: string; windows: TmuxWindow[]; elsewhere: boolean }
  | { kind: 'window'; session: string; window: TmuxWindow };

/** The left-rail panel: every session and its windows. */
class SessionTree implements vscode.TreeDataProvider<Node> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private last = '';
  private roots: Node[] = [];
  /** The attached session's rows, by window id. */
  private rows = new Map<string, Node>();

  async getChildren(node?: Node): Promise<Node[]> {
    const tmux = makeTmux();
    if (!node) {
      this.roots = await Promise.all((await tmux.sessions()).map(async ({ name, viewers }): Promise<Node> => ({
        kind: 'session',
        name,
        windows: await tmux.listWindows(name).catch(() => []),
        elsewhere: viewers.some((v) => !v.startsWith(`tmuxtabs-${process.pid}-`)),
      })));
      return this.roots;
    }
    if (node.kind !== 'session') {
      return [];
    }
    const rows = (await tmux.listWindows(node.name)).map((window): Node => ({ kind: 'window', session: node.name, window }));
    if (node.name === session) {
      this.rows = new Map(rows.map((r) => [r.kind === 'window' ? r.window.id : '', r]));
    }
    return rows;
  }

  getParent(node: Node): Node | undefined {
    return node.kind === 'window' ? this.roots.find((r) => r.kind === 'session' && r.name === node.session) : undefined;
  }

  /** The row of a window of the attached session, if the panel has listed it. */
  row(id: string): Node | undefined {
    const row = this.rows.get(id);
    return row?.kind === 'window' && row.session === session ? row : undefined;
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === 'window') {
      const w = node.window;
      const item = new vscode.TreeItem(windowName(w));
      item.id = `window:${node.session}:${w.id}`;
      item.iconPath = artwork(toolOf(w.command));
      const closed = node.session === session && !tabs.has(w.id) ? 'running, tab closed' : '';
      const doing = MARKS[stateOf(w)]?.[2].toLowerCase() ?? '';
      item.description = [w.index, closed, doing, tildePath(w.path, os.homedir())].filter((x) => x !== '').join(' \u00b7 ');
      item.tooltip = [describe(w, os.homedir()), closed || doing ? [closed, doing].filter(Boolean).join(', ') : ''].filter(Boolean).join('\n');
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
    const waiting = attached ? 0 : node.windows.filter((w) => stateOf(w) === 'waiting').length;
    item.description = [
      waiting > 0 ? `! ${waiting} waiting` : '',
      attached ? 'attached' : `running, ${count(node.windows.length, 'window')}`,
      node.elsewhere ? `${attached ? 'also ' : ''}open in another VS Code window` : '',
    ].filter(Boolean).join(' \u00b7 ');
    item.tooltip = attached ? undefined : `${node.name}: click to attach`;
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
    for (const { name, viewers } of await tmux.sessions()) {
      const windows = await tmux.listWindows(name);
      const elsewhere = viewers.some((v) => !v.startsWith(`tmuxtabs-${process.pid}-`));
      all.push([name, elsewhere, windows.map((w) => [w.id, w.index, windowName(w), toolOf(w.command), tabs.has(w.id), stateOf(w), w.path])]);
    }
    const now = JSON.stringify([session, all]);
    if (now !== this.last) {
      this.last = now;
      this.refresh();
    }
  }
}

/** Brings a window's tab to the front, opening it again if it was closed. */
async function showWindow(target: string | Node, from?: string): Promise<void> {
  if (typeof target !== 'string' && target.kind !== 'window') {
    return;
  }
  const [id, of] = typeof target === 'string' ? [target, from] : [target.window.id, target.session]; // a click, or the row's menu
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

/** The panel's trash button, or Delete on a row, after confirming. */
async function treeKill(clicked?: Node): Promise<void> {
  const node = clicked ?? (await focusedRow());
  if (!node) {
    return;
  }
  if (node.kind === 'window') {
    return confirmKill(node.window, node.session);
  }
  const tmux = makeTmux();
  const windows = await tmux.listWindows(node.name);
  const names = windows.slice(0, 10).map((w) => describe(w, os.homedir()));
  if (windows.length > names.length) {
    names.push(`and ${windows.length - names.length} more`);
  }
  const what = windows.length === 1 ? 'Its window' : `Its ${windows.length} windows`;
  if (!(await sure(`Kill the whole tmux session "${node.name}"? ${what} and everything running there will stop.`, names.join('\n')))) {
    return;
  }
  if (node.name === session) {
    await locked(detach);
  }
  await tmux.killSession(node.name);
  await forgetSession(node.name);
}

/** Turns each pane of the active window into its own window, so VS Code can arrange them as tabs. */
async function splitPanes(): Promise<void> {
  const active = vscode.window.activeTerminal;
  const entry = [...tabs.values()].find((t) => t.terminal === active);
  if (!entry) {
    vscode.window.showInformationMessage('tmux Tabs: click a tmux tab first.');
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
    return offerSession('no session is attached.');
  }
  const tmux = makeTmux();
  const windows = await tmux.listWindows(session);
  const closed = windows.filter((w) => !tabs.has(w.id) && hidden.some((h) => h.id === w.id));
  if (closed.length === 0) {
    vscode.window.showInformationMessage('tmux Tabs: no closed tabs to reopen.');
    return;
  }
  const pick = await vscode.window.showQuickPick(
    closed.map((w) => ({ label: windowName(w), description: `${w.index} \u00b7 ${tildePath(w.path, os.homedir())}`, w })),
    { placeHolder: 'Reopen which tab?' }
  );
  if (!pick) {
    return;
  }
  await showWindow(pick.w.id);
}

/** Finds out whether there is a tmux to run, which decides what the empty panel says. */
async function checkTmux(): Promise<boolean> {
  const found = await makeTmux().installed();
  if (missing === found) {
    missing = !found;
    await vscode.commands.executeCommand('setContext', 'tmuxtabs.tmuxMissing', missing);
    panel?.tree.refresh();
  }
  return found;
}

/** "Check again" in the panel. */
async function checkAgain(): Promise<void> {
  if (await checkTmux()) {
    vscode.window.showInformationMessage('tmux Tabs: found tmux.');
  }
}

function sayMissing(): void {
  const configured = vscode.workspace.getConfiguration('tmuxtabs').get<string>('tmuxPath');
  const why = configured
    ? `can't run tmux at "${configured}". Check the setting.`
    : "tmux isn't installed. On a Mac, run `brew install tmux` in a terminal.";
  void vscode.window.showErrorMessage(`tmux Tabs: ${why}`, 'Check again', 'Open setting').then((answer) => {
    if (answer) {
      void vscode.commands.executeCommand(answer === 'Check again' ? 'tmuxtabs.checkTmux' : 'tmuxtabs.openTmuxSetting');
    }
  });
}

/** Registers a command that needs tmux. Whatever goes wrong is shown: a button in the panel would fail silently. */
function command(id: string, run: (...args: never[]) => Promise<void>): vscode.Disposable {
  return vscode.commands.registerCommand(id, async (...args: unknown[]) => {
    if (!(await checkTmux())) {
      return sayMissing();
    }
    try {
      await run(...(args as never[]));
    } catch (e) {
      void vscode.window.showErrorMessage(`tmux Tabs: ${e instanceof Error ? e.message : String(e)}`);
    }
    panel?.tree.refresh();
  });
}

/** What the VS Code tests use. */
interface Exports {
  tree: vscode.TreeDataProvider<Node>;
  drop: DropView;
  badges: vscode.FileDecorationProvider;
  owners: Map<number, string>;
  reattach: () => Promise<void>;
  view: vscode.TreeView<Node>;
  memory: typeof memory;
  tabActive: () => boolean;
}

export function activate(context: vscode.ExtensionContext): Exports {
  memory = { workspace: context.workspaceState, everywhere: context.globalState };
  iconDirs = { media: vscode.Uri.joinPath(context.extensionUri, 'media'), storage: context.globalStorageUri };
  context.subscriptions.push(
    command('tmuxtabs.attach', attach),
    command('tmuxtabs.newSession', newSession),
    command('tmuxtabs.showWindow', showWindow),
    command('tmuxtabs.treeKill', treeKill),
    command('tmuxtabs.tabDetach', tabDetach),
    command('tmuxtabs.tabKill', tabKill),
    command('tmuxtabs.tabRename', tabRename),
    command('tmuxtabs.treeRename', treeRename),
    vscode.window.registerFileDecorationProvider(badges),
    command('tmuxtabs.newWindow', newWindow),
    command('tmuxtabs.showHidden', showHidden),
    command('tmuxtabs.killWindow', killWindow),
    command('tmuxtabs.detachAll', detachAll),
    command('tmuxtabs.splitPanes', splitPanes),
    command('tmuxtabs.splitRight', splitRight),
    command('tmuxtabs.renameTab', renameActive),
    command('tmuxtabs.newHomeSession', newSession),
    command('tmuxtabs.treeKillSession', treeKill),
    vscode.commands.registerCommand('tmuxtabs.checkTmux', checkAgain),
    vscode.commands.registerCommand('tmuxtabs.openTmuxSetting', () => vscode.commands.executeCommand('workbench.action.openSettings', 'tmuxtabs.tmuxPath')),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('tmuxtabs')) {
        void checkTmux();
      }
    }),
    vscode.window.onDidOpenTerminal((opened) => void replaceCopy(opened).catch(() => undefined)),
    vscode.window.onDidChangeActiveTerminal(updateActive),
    vscode.window.tabGroups.onDidChangeTabGroups(() => {
      updateActive();
      void saveLayout();
    }),
    vscode.window.tabGroups.onDidChangeTabs(() => {
      updateActive();
      void saveLayout();
    }),
    vscode.window.onDidCloseTerminal((closed) => {
      for (const [id, tab] of tabs) {
        if (tab.terminal !== closed) {
          continue;
        }
        tabs.delete(id);
        if (shuttingDown) {
          return;
        }
        updateActive();
        panel?.tree.refresh();
        // A reload closes every terminal first, then stops this host within moments.
        // Wait before counting this as the user hiding the window: if the host stops
        // first, the timer never fires and nothing is hidden.
        const [of, on] = [session, server];
        const timer = setTimeout(() => void locked(async () => {
          const tmux = makeTmux();
          // The tab also closes when its window ends or tmux stops. Neither is the user hiding it.
          const windows = of && of === session && on === server ? await look(tmux, tab.view) : [];
          if (pendingHide.get(id)?.timer === timer) {
            pendingHide.delete(id);
          }
          // Closing a tab only detaches. The window keeps running and goes to the hidden list.
          const running = windows ? windows.some((w) => w.id === id) : !gone;
          if (running && !tabs.has(id)) {
            hidden = [...hidden.filter((h) => h.id !== id), tab.ref];
            if (windows) {
              void hintOnce('closedHint', "Closed the tab. It's still running in tmux. Click it in the tmux Tabs panel to reopen it, or use the trash there to stop it.");
            }
          }
          await tmux.killView(tab.view).catch(() => undefined);
          await saveLayout();
        }).catch(() => undefined), HIDE_DELAY_MS);
        pendingHide.set(id, { timer, view: tab.view });
      }
    }),
    // Sizes change without any tab event, so check the layout every few seconds.
    { dispose: () => clearInterval(timer) }
  );
  const tree = new SessionTree();
  const view = vscode.window.createTreeView('tmuxtabs.sessions', { treeDataProvider: tree });
  panel = { tree, view };
  const store = new FileStore(path.join(stateDir(), 'files'));
  const drop = new DropView(store, dropTarget);
  const dropView = vscode.window.createTreeView('tmuxtabs.files', { treeDataProvider: drop, dragAndDropController: drop });
  void store.cleanup().catch(() => undefined);
  const dropTimer = setInterval(() => dropView.visible && drop.refresh(), 60000); // the ages, and drops in other windows
  const say = (e: unknown) => void vscode.window.showErrorMessage(`tmux Tabs: ${e instanceof Error ? e.message : String(e)}`);
  context.subscriptions.push(
    dropView,
    { dispose: () => clearInterval(dropTimer) },
    dropView.onDidChangeVisibility(() => drop.refresh()),
    vscode.commands.registerCommand('tmuxtabs.copyPath', (row) => drop.copy(row).catch(say)),
    vscode.commands.registerCommand('tmuxtabs.typePath', (row) => drop.type(row).catch(say))
  );
  const treeTimer = setInterval(() => {
    if (view.visible) {
      void tree.poll().catch(() => undefined);
      markRow();
    }
  }, 2000);
  context.subscriptions.push(view, { dispose: () => clearInterval(treeTimer) });
  const timer = setInterval(() => void saveLayout(), 3000);
  const syncTimer = setInterval(() => {
    if (missing) {
      void checkTmux();
    }
    updateActive(); // in case a change came without an event
    if (busy === 0) {
      void syncWindows().catch(() => undefined);
    }
  }, 2000);
  context.subscriptions.push({ dispose: () => clearInterval(syncTimer) });
  for (const key of ['attached', 'tabActive', 'tmuxMissing']) {
    void vscode.commands.executeCommand('setContext', `tmuxtabs.${key}`, false); // a new start keeps old values
  }
  void checkTmux().then((found) => (found ? reattach() : undefined)).catch(() => undefined);
  // Views left by a window that was closed or reloaded. The second pass gets those too recent for the first.
  const sweep = () => void locked(() => makeTmux().cleanupViews(new Set([...tabs.values()].map((t) => t.view)))).catch(() => undefined);
  sweep();
  const later = setTimeout(sweep, 35000);
  context.subscriptions.push({ dispose: () => clearTimeout(later) });
  return { tree, drop, badges, owners, reattach, view, memory, tabActive: () => wasActive };
}

export async function deactivate(): Promise<void> {
  // No save here: by now VS Code may have closed the terminals, and an empty layout
  // must never overwrite the file. The file already holds the last good state (saved on every change and every 3 seconds).
  shuttingDown = true;
  const views = [...pendingHide.values()].map((p) => p.view); // on a reload, terminals close just before this
  for (const { timer } of pendingHide.values()) {
    clearTimeout(timer);
  }
  pendingHide.clear();
  // Close our remaining terminals. VS Code keeps terminal processes alive across a reload,
  // and an unknown leftover would duplicate every tab on attach.
  // Closing an attach client does not touch the tmux window, which keeps running.
  const tmux = makeTmux();
  if (session && tabs.size + views.length > 0) {
    await look(tmux, views[0]); // keeps a session that was ended elsewhere from stopping with its last tab
  }
  for (const tab of tabs.values()) {
    tab.terminal.dispose();
    await tmux.killView(tab.view).catch(() => undefined);
  }
  tabs.clear();
  for (const view of views) {
    await tmux.killView(view).catch(() => undefined);
  }
}
