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

/**
 * The text of a tab. A session name wins over the tmux window name. Other pane titles
 * are ignored, because shells change them often. The mark is dropped so a spinner does not rename the tab.
 */
export function windowName(w: { name: string; title: string; custom?: string; command?: string }): string {
  if (w.custom) {
    return w.custom;
  }
  // tmux names a window after its process, and Claude Code's is called claude.exe.
  const name = w.name === 'claude.exe' ? 'claude' : w.name;
  if (toolOf(w.command ?? '') === 'codex') {
    return codexSession(w.title) || name; // its spinner looks like Claude's, so it is read first
  }
  // OpenCode sets "OC | name" itself. Antigravity's "AG | name" comes from our title script.
  const prefix = toolOf(w.command ?? '') === 'antigravity' ? /^AG \| (.+)$/ : /^OC \| (.+)$/;
  const session = prefix.exec(w.title)?.[1].trim();
  return session || (CLAUDE_MARK.test(w.title) ? w.title.replace(CLAUDE_MARK, '').trim() : '') || name;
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
export function toolOf(command: string): '' | 'claude' | 'codex' | 'opencode' | 'antigravity' {
  if (isClaude(command)) {
    return 'claude';
  }
  if (/^codex/.test(command)) {
    return 'codex';
  }
  if (command === 'opencode') {
    return 'opencode';
  }
  return /^(antigravity|agy)$/.test(command) ? 'antigravity' : '';
}

/** Whether a pane is back at a plain shell prompt, so nothing in it can still be working. */
export function isShell(command: string): boolean {
  return /^-?(ba|z|da|k|tc|c|fi)?sh$/.test(command);
}

/** Whether the program in a pane is Claude Code. */
export function isClaude(command: string): boolean {
  return /^claude(\.exe)?$/.test(command);
}
