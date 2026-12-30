// Pure layout logic: no vscode import, so it runs under node:test.
//
// A layout is VS Code's editor-group tree. Containers have `groups` and an
// `orientation`. Leaves are editor groups and carry the tmux windows shown in
// them, in tab order. Sizes are fractions of the parent, and siblings sum to 1.

export interface WindowRef {
  id: string; // tmux window id, e.g. "@3". Used first when matching.
  name: string; // tmux window name. Used when the id no longer exists (after a tmux restart).
}

export interface LayoutNode {
  orientation?: number;
  size?: number;
  groups?: LayoutNode[];
  windows?: WindowRef[];
}

export interface SavedLayout {
  version: 1;
  session: string;
  root: LayoutNode;
  hidden: WindowRef[];
  server?: string; // the tmux server the window ids belong to
  owner?: number; // process id of the VS Code window that saved it
  savedAt: string;
}

/** The editor-group tree, as VS Code reports it, with no windows yet. */
export interface RawNode {
  orientation?: number;
  size?: number;
  groups?: RawNode[];
}

/**
 * Builds a LayoutNode from VS Code's raw tree. `windowsPerLeaf[i]` holds the
 * windows of the i-th leaf, counting leaves left to right, depth first.
 * Throws if the counts disagree.
 */
export function fromRaw(raw: RawNode, windowsPerLeaf: WindowRef[][]): LayoutNode {
  let leaf = 0;
  const walk = (node: RawNode): LayoutNode => {
    if (node.groups && node.groups.length > 0) {
      return {
        orientation: node.orientation,
        size: node.size,
        groups: node.groups.map(walk),
      };
    }
    const windows = windowsPerLeaf[leaf];
    if (!windows) {
      throw new Error(`layout has more leaves than windowsPerLeaf (${windowsPerLeaf.length})`);
    }
    leaf++;
    return { size: node.size, windows };
  };
  const root = walk(raw);
  if (leaf !== windowsPerLeaf.length) {
    throw new Error(`layout has ${leaf} leaves but ${windowsPerLeaf.length} were given`);
  }
  return root;
}

/** Leaves in left-to-right, depth-first order. Matches VS Code's view column order. */
export function leaves(root: LayoutNode): LayoutNode[] {
  if (!root.groups || root.groups.length === 0) {
    return [root];
  }
  return root.groups.flatMap(leaves);
}

/** Layout for VS Code's vscode.setEditorLayout: structure and sizes only, no windows. */
export function toEditorLayout(node: LayoutNode): RawNode {
  if (!node.groups || node.groups.length === 0) {
    return { size: normalizeSize(node.size) };
  }
  return {
    orientation: node.orientation ?? 0,
    size: normalizeSize(node.size),
    groups: node.groups.map(toEditorLayout),
  };
}

/** Sizes are relative to siblings, so a missing or bad size becomes an even share. */
function normalizeSize(size: number | undefined): number | undefined {
  return size !== undefined && Number.isFinite(size) && size > 0 ? size : undefined;
}

/** Scales sibling sizes so they sum to 1. Applied at every level, so pixel sizes from VS Code become fractions. */
export function normalize(node: LayoutNode): LayoutNode {
  if (!node.groups || node.groups.length === 0) {
    return { ...node };
  }
  const total = node.groups.reduce((sum, g) => sum + (g.size && g.size > 0 ? g.size : 0), 0);
  const even = 1 / node.groups.length;
  return {
    ...node,
    groups: node.groups.map((g) => ({
      ...normalize(g),
      size: total > 0 && g.size && g.size > 0 ? g.size / total : even,
    })),
  };
}

/**
 * The layout without the leaves that `keep` turns down, so that no pane is made only to stay empty.
 * `columns[i]` is the new place of the i-th old leaf, counting from 1 as VS Code does.
 */
export function prune(root: LayoutNode, keep: boolean[]): { root: LayoutNode; columns: (number | undefined)[] } {
  let leaf = 0;
  let column = 0;
  const columns: (number | undefined)[] = [];
  const walk = (node: LayoutNode): LayoutNode | undefined => {
    if (!node.groups || node.groups.length === 0) {
      const kept = keep[leaf++];
      columns.push(kept ? ++column : undefined);
      return kept ? node : undefined;
    }
    const groups = node.groups.flatMap((child): LayoutNode[] => {
      const left = walk(child);
      if (!left) {
        return [];
      }
      // Rows and columns take turns going down the tree. A container left with one child, itself a
      // container, would break that, so its grandchildren, which run this way, move up here.
      const only = left.groups?.length === 1 ? left.groups[0] : undefined;
      if (!only) {
        return [left];
      }
      return only.groups?.length
        ? only.groups.map((g) => ({ ...g, size: (left.size ?? 1) * (g.size ?? 1 / only.groups!.length) }))
        : [{ ...only, size: left.size }];
    });
    return groups.length > 0 ? { ...node, groups } : undefined;
  };
  const left = walk(root);
  if (!left) {
    return { root: { orientation: 0, groups: [{ size: 1 }] }, columns };
  }
  if (!left.groups) {
    return { root: { orientation: 0, groups: [left] }, columns };
  }
  const only = left.groups.length === 1 ? left.groups[0] : undefined;
  return only?.groups?.length
    ? { root: { ...only, orientation: left.orientation === 1 ? 0 : 1 }, columns }
    : { root: left, columns };
}

/**
 * Finds the saved windows among the current ones, each at most once. Ids win, unless tmux has
 * restarted since: it numbers from @0 again, so an old id is then some other window's. What is
 * left is matched by name.
 */
export function resolveWindows<T extends { id: string; name: string }>(refs: WindowRef[], current: T[], sameServer = true): Map<WindowRef, T> {
  const found = new Map<WindowRef, T>();
  const free = new Set(current);
  const match = (same: (ref: WindowRef, w: T) => boolean) => {
    for (const ref of refs) {
      const w = found.has(ref) ? undefined : [...free].find((x) => same(ref, x));
      if (w) {
        found.set(ref, w);
        free.delete(w);
      }
    }
  };
  if (sameServer) {
    match((ref, w) => ref.id === w.id);
  }
  match((ref, w) => ref.name === w.name);
  return found;
}

export function parseSaved(text: string): SavedLayout | undefined {
  try {
    const data = JSON.parse(text) as Partial<SavedLayout>;
    if (data.version !== 1 || typeof data.session !== 'string' || !data.root || !Array.isArray(data.hidden)) {
      return undefined;
    }
    return data as SavedLayout;
  } catch {
    return undefined;
  }
}

/** The status mark Claude Code puts in front of its terminal title: a star, or a spinner frame while working. */
const CLAUDE_MARK = /^[\u00b7\u2722\u2733\u2736\u273b\u273d\u2800-\u28ff]\s+/;

/**
 * The session name in a Codex title, "name | project". While working it starts with a spinner, and
 * while waiting with "Action Required". Before the session has a name the title is just the project.
 */
function codexSession(title: string): string {
  const rest = title.replace(/^(?:[\u2800-\u28ff]\s+|\[ [!.] \] Action Required(?: \| )?)/, '');
  return rest.slice(0, Math.max(rest.lastIndexOf(' | '), 0)).trim();
}

/** tmux names a window after its process. These read better than the names some tools' processes have. */
function processName(name: string): string {
  return name === 'claude.exe' ? 'Claude' : GROK.test(name) ? 'grok' : name;
}

/** Grok Build's process. Homebrew's is named after its download, cut short: "agent-host-2.0.". */
const GROK = /^(grok|agent-host(-[\d.]*)?)$/;

/**
 * The text of a tab. A session name wins over the tmux window name. Other pane titles
 * are ignored, because shells change them often. The mark is dropped so a spinner does not rename the tab.
 */
export function windowName(w: { name: string; title: string; custom?: string; command?: string }): string {
  if (w.custom) {
    return w.custom;
  }
  const name = processName(w.name);
  if (toolOf(w.command ?? '') === 'codex') {
    return codexSession(w.title) || name; // its spinner looks like Claude's, so it is read first
  }
  if (toolOf(w.command ?? '') === 'grok') {
    // "name - grok", or "⠴ - what it's doing - name - grok" while it works (no name at first).
    const parts = w.title.split(' - ').slice(0, -1);
    return parts.slice(/^[\u2800-\u28ff]$/.test(parts[0] ?? '') ? 2 : 0).join(' - ').trim() || name;
  }
  // OpenCode and Copilot set these themselves. Antigravity's "AG | name" comes from our title script.
  const pattern = { antigravity: /^AG \| (.+)$/, copilot: /^(.+) - GitHub Copilot$/ }[toolOf(w.command ?? '') as string] ?? /^OC \| (.+)$/;
  const session = pattern.exec(w.title)?.[1].trim();
  const claude = CLAUDE_MARK.test(w.title) ? w.title.replace(CLAUDE_MARK, '').trim() : '';
  return session || (claude === 'Claude Code' ? 'Claude' : claude) || name; // its title before a session has a name
}

/** An invisible character. Tabs are found by their text, so two with the same name must still differ. */
const UNSEEN = '\u200b';

/**
 * `name`, made different from every label in `taken` without looking different.
 * Keeps `current` when it already reads as `name`, so a tab is not renamed for nothing.
 */
export function uniqueLabel(name: string, taken: ReadonlySet<string>, current?: string): string {
  if (current !== undefined && current.split(UNSEEN).join('') === name && !taken.has(current)) {
    return current;
  }
  let label = name;
  while (taken.has(label)) {
    label += UNSEEN;
  }
  return label;
}

/**
 * What Codex is doing, read from the title it gives its terminal. Its hooks can't say: they run in a
 * shared background service that doesn't know which tmux window a session is in.
 */
export function codexState(title: string, current: string): string {
  if (/^\[ [!.] \] Action Required/.test(title)) {
    return 'waiting';
  }
  if (/^[\u2800-\u28ff] /.test(title)) {
    return 'working'; // a spinner frame
  }
  // The spinner has gone: it just finished, or it is still showing that it did.
  return current === 'working' || current === 'waiting' || current === 'done' ? 'done' : '';
}

/** The AI tool a pane is running, by its process name, or '' for anything else. */
export function toolOf(command: string): '' | 'claude' | 'codex' | 'opencode' | 'antigravity' | 'copilot' | 'grok' {
  if (isClaude(command)) {
    return 'claude';
  }
  if (/^codex/.test(command)) {
    return 'codex';
  }
  if (command === 'opencode' || command === 'copilot') {
    return command;
  }
  if (GROK.test(command)) {
    return 'grok';
  }
  return /^(antigravity|agy)$/.test(command) ? 'antigravity' : '';
}

/** What a window's tool is doing: working, waiting, done or ''. For windows with no tab here too. */
export function stateOf(w: { command: string; title: string; state?: string; panes: number }): string {
  if (toolOf(w.command) === 'codex') {
    return codexState(w.title, w.state ?? '');
  }
  return toolOf(w.command) !== '' || w.panes > 1 ? (w.state ?? '') : '';
}

/** "1 window", "2 windows". */
export function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}

/** A folder with the home folder written as "~". */
export function tildePath(folder: string, home: string): string {
  return folder === home || folder.startsWith(`${home}/`) ? `~${folder.slice(home.length)}` : folder;
}

/** A folder in a few words: its name, and for a git worktree the project it belongs to. */
export function placeOf(folder: string, home: string): { project: string; leaf: string } {
  const tree = /([^/]+)(?:\/\.[^/]+)?\/\.?worktrees\/([^/]+)/.exec(folder);
  if (tree) {
    return { project: tree[1], leaf: tree[2] };
  }
  return { project: '', leaf: folder === home ? '~' : folder.split('/').filter(Boolean).pop() ?? '/' };
}

/** What tells a window from others of the same name: "zsh \u00b7 3 \u00b7 ~/api". */
export function describe(w: { name: string; title: string; custom?: string; command?: string; index: number; path: string }, home: string): string {
  return [windowName(w), w.index, tildePath(w.path, home)].filter((x) => x !== '').join(' \u00b7 ');
}

/**
 * The name typed into VS Code's own Rename, or undefined. Every name we give a terminal is in
 * `given`, so any other one is not ours. When the box is emptied VS Code goes back to the name of
 * the program, tmux, which nobody typed.
 */
export function typedName(name: string, given: ReadonlySet<string>, program: string): string | undefined {
  const clean = name.replace(/[\u200b\u2063]/g, '').trim();
  return given.has(name) || clean === '' || clean === program ? undefined : clean;
}

/** A folder's name as a tmux session name, which can't have "." or ":" in it. */
function sessionName(folder: string): string {
  return (folder.split('/').pop() || 'root').replace(/[.:\s]+/g, '-');
}

/**
 * The session for a project folder: one it has already, or the name for a new one. Two folders of
 * the same name don't share. A session with no recorded folder was made by an older version, or by
 * hand. It is taken by its name, as before, unless it was started in another folder of that name.
 */
export function sessionFor(
  folder: string,
  sessions: { name: string; folder: string; path: string }[],
  base = sessionName(folder)
): { name: string; exists: boolean; wanted: string } {
  const parent = sessionName(folder.split('/').slice(0, -1).join('/'));
  const names = [base, `${parent}-${base}`];
  const owner = (s: { name: string; folder: string; path: string }) =>
    s.folder || (sessionName(s.path) === s.name ? s.path : s.path === folder && s.name === base ? folder : '');
  const own = sessions.filter((s) => owner(s) === folder && (s.folder || names.includes(s.name)));
  const found =
    own.find((s) => s.name === base) ??
    own[0] ??
    names.map((name) => sessions.find((s) => s.name === name && owner(s) === '')).find((s) => s);
  if (found) {
    return { name: found.name, exists: true, wanted: base };
  }
  const taken = new Set(sessions.map((s) => s.name));
  for (let i = 2; taken.has(names[names.length - 1]) && names.every((n) => taken.has(n)); i++) {
    names.push(`${parent}-${base}-${i}`);
  }
  return { name: names.find((n) => !taken.has(n))!, exists: false, wanted: base };
}

/** Whether a pane is back at a plain shell prompt, so nothing in it can still be working. */
export function isShell(command: string): boolean {
  return /^-?(ba|z|da|k|tc|c|fi)?sh$/.test(command);
}

/** Whether the program in a pane is Claude Code. */
export function isClaude(command: string): boolean {
  return /^claude(\.exe)?$/.test(command);
}
