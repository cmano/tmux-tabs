import { execFile } from 'node:child_process';
import * as fs from 'node:fs';

export interface TmuxWindow {
  index: number;
  id: string; // e.g. "@3"
  name: string;
  panes: number;
  command: string; // what runs in the active pane, e.g. "zsh" or "claude.exe"
  title: string; // the active pane's title, set by the program running in it
  state?: string; // what Claude said it is doing: working, waiting or done
  custom?: string; // a name the user gave the tab, which wins over automatic names
}

export interface TmuxOptions {
  /** Absolute path or a name on PATH. */
  binary?: string;
  /** Passed as `tmux -L <socket>`. Empty means the default server. */
  socket?: string;
}

/** User option set on every view session we create. */
const VIEW_MARK = '@tmuxtabs_view';

const NO_SERVER =/no server running|error connecting to|no such file or directory/i;

/** Finds a tmux binary. Checks the common Homebrew and system paths first, because a GUI-launched VS Code has a short PATH. */
export function findTmux(configured?: string): string {
  if (configured) {
    return configured;
  }
  for (const candidate of ['/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux']) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return 'tmux';
}

export class Tmux {
  readonly binary: string;
  private readonly socket: string;

  constructor(options: TmuxOptions = {}) {
    this.binary = options.binary || findTmux();
    this.socket = options.socket || '';
  }

  /** Runs tmux with the given arguments. Never goes through a shell. */
  run(args: string[]): Promise<string> {
    const full = this.socket ? ['-L', this.socket, ...args] : args;
    return new Promise((resolve, reject) => {
      execFile(this.binary, full, { encoding: 'utf8' }, (err, stdout, stderr) => {
        if (err) {
          reject(new Error((stderr || err.message).trim()));
        } else {
          resolve(stdout);
        }
      });
    });
  }

  /** Session names on the server. Empty when no server is running. */
  async listSessions(): Promise<string[]> {
    try {
      const out = await this.run(['list-sessions', '-F', '#{session_name}']);
      return lines(out);
    } catch (e) {
      if (NO_SERVER.test(String(e))) {
        return [];
      }
      throw e;
    }
  }

  async listWindows(session: string): Promise<TmuxWindow[]> {
    const out = await this.run([
      'list-windows',
      '-t',
      session,
      '-F',
      '#{window_index}\t#{window_id}\t#{window_name}\t#{window_panes}\t#{pane_current_command}\t#{@tmuxtabs_state}\t#{@tmuxtabs_name}\t#{pane_title}',
    ]);
    return lines(out).map((line) => {
      const [index, id, name, panes, command, state, custom, ...title] = line.split('\t');
      return { index: Number(index), id, name, panes: Number(panes), command, state, custom, title: title.join(' ') };
    });
  }

  /** Creates a window in `session` and returns its id. */
  async newWindow(session: string, name?: string, cwd?: string): Promise<string> {
    const args = ['new-window', '-t', session, '-P', '-F', '#{window_id}'];
    if (name) {
      args.push('-n', name);
    }
    if (cwd) {
      args.push('-c', cwd);
    }
    return (await this.run(args)).trim();
  }

  /** Pane ids in a window, in order. */
  async listPanes(windowId: string): Promise<string[]> {
    return lines(await this.run(['list-panes', '-t', windowId, '-F', '#{pane_id}']));
  }

  /** Moves a pane into a window of its own, without switching to it. */
  async breakPane(paneId: string): Promise<void> {
    await this.run(['break-pane', '-d', '-s', paneId]);
  }

  async renameWindow(windowId: string, name: string): Promise<void> {
    await this.run(['rename-window', '-t', windowId, name]);
  }

  async killWindow(windowId: string): Promise<void> {
    await this.run(['kill-window', '-t', windowId]);
  }

  /**
   * Creates a view session grouped with `group`. Grouped sessions share windows but
   * each keeps its own current window, so every editor tab can show a different window.
   * Not destroy-unattached: that would remove the view before its terminal attaches.
   * Views are removed when their tab closes, or by cleanupViews after a crash.
   */
  async createView(group: string, view: string, windowId: string): Promise<void> {
    await this.run(['new-session', '-d', '-t', group, '-s', view]);
    await this.run(['set-option', '-t', view, 'status', 'off']);
    // Marks this session as ours, so cleanup never touches sessions the user made.
    await this.run(['set-option', '-t', view, VIEW_MARK, '1']);
    await this.run(['select-window', '-t', `${view}:${windowId}`]);
  }

  /** The window each session is showing right now, by session name. */
  async currentWindows(): Promise<Map<string, string>> {
    const out = await this.run(['list-sessions', '-F', '#{session_name}\t#{window_id}']);
    return new Map(lines(out).map((line) => line.split('\t') as [string, string]));
  }

  async selectWindow(view: string, windowId: string): Promise<void> {
    await this.run(['select-window', '-t', `${view}:${windowId}`]);
  }

  /**
   * Removes view sessions that we created and that no terminal is attached to. `keep` names
   * views of tabs that are open here: a terminal can take a while to connect to its view.
   */
  async cleanupViews(keep: ReadonlySet<string> = new Set()): Promise<void> {
    const out = await this.run([
      'list-sessions',
      '-F',
      `#{session_name}\t#{session_attached}\t#{${VIEW_MARK}}`,
    ]).catch(() => '');
    for (const line of lines(out)) {
      const [name, attached, mark] = line.split('\t');
      if (mark === '1' && attached === '0' && !keep.has(name)) {
        await this.killView(name);
      }
    }
  }

  /** Every session except our own view helpers. */
  async userSessions(): Promise<string[]> {
    return (await this.sessionRows()).filter((r) => !r.ours).map((r) => r.name);
  }

  private async sessionRows(): Promise<{ name: string; ours: boolean; group: string }[]> {
    const out = await this.run([
      'list-sessions',
      '-F',
      `#{session_name}\t#{${VIEW_MARK}}\t#{session_group}`,
    ]).catch(() => '');
    return lines(out).map((line) => {
      const [name, mark, group] = line.split('\t');
      return { name, ours: mark === '1', group: group ?? '' };
    });
  }

  /**
   * Ends a session. Our views of it go too, or they would keep its windows running. Another
   * session of the user's own that shares those windows keeps them.
   */
  async killSession(name: string): Promise<void> {
    const rows = await this.sessionRows();
    const group = rows.find((r) => r.name === name)?.group;
    for (const r of rows) {
      if (r.ours && group && r.group === group) {
        await this.killView(r.name);
      }
    }
    // "=" means this exact name: tmux would otherwise accept a session that only starts with it.
    await this.run(['kill-session', '-t', `=${name}`]);
  }

  /** Gives a window a name of the user's choosing, or with '' goes back to automatic names. */
  async setName(windowId: string, name: string): Promise<void> {
    const clean = name.replace(/[\t\r\n]+/g, ' ').trim();
    if (clean) {
      await this.run(['rename-window', '-t', windowId, '--', clean]);
      await this.run(['set-option', '-w', '-t', windowId, '@tmuxtabs_name', clean]);
    } else {
      await this.run(['set-option', '-w', '-u', '-t', windowId, '@tmuxtabs_name']);
      await this.run(['set-option', '-w', '-u', '-t', windowId, 'automatic-rename']);
    }
  }

  async setState(windowId: string, state: string): Promise<void> {
    if (!state) {
      return this.clearState(windowId);
    }
    await this.run(['set-option', '-w', '-t', windowId, '@tmuxtabs_state', state]);
  }

  async clearState(windowId: string): Promise<void> {
    await this.run(['set-option', '-w', '-u', '-t', windowId, '@tmuxtabs_state']);
  }

  async killView(view: string): Promise<void> {
    try {
      await this.run(['kill-session', '-t', view]);
    } catch (e) {
      // Already gone (destroy-unattached ran first). Nothing to do.
      if (!/can't find session/i.test(String(e))) {
        throw e;
      }
    }
  }

  /** Arguments for a terminal that attaches to a view session. */
  attachArgs(view: string): string[] {
    return this.socket ? ['-L', this.socket, 'attach-session', '-t', view] : ['attach-session', '-t', view];
  }
}

function lines(out: string): string[] {
  return out.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
}
