import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import { CURSOR, cursorTerminals } from './layout';

export interface TmuxWindow {
  index: number;
  id: string; // e.g. "@3"
  name: string;
  panes: number;
  command: string; // what runs in the active pane, e.g. "zsh" or "claude.exe"
  title: string; // the active pane's title, set by the program running in it
  path: string; // the folder the active pane is in
  state?: string; // what Claude said it is doing: working, waiting or done
  custom?: string; // a name the user gave the tab, which wins over automatic names
}

export interface TmuxOptions {
  /** Absolute path or a name on PATH. */
  binary?: string;
  /** Passed as `tmux -L <socket>`. Empty means the default server. */
  socket?: string;
}

/** A session of the user's own. */
export interface TmuxSession {
  name: string;
  folder: string; // the project folder it was made for, or '' when that was not recorded
  path: string; // the folder it was started in
  viewers: string[]; // our views of it that a terminal is showing right now, in any VS Code window
}

/** User option set on every view session we create. */
const VIEW_MARK = '@tmuxtabs_view';
/** User option on a session made for a project folder: that folder. */
const FOLDER_MARK = '@tmuxtabs_folder';

const NO_SERVER =/no server running|error connecting to|no such file or directory/i;

/** Whether a tmux error means the session has ended, rather than some passing trouble. */
export function isGone(error: unknown): boolean {
  return NO_SERVER.test(String(error)) || /can't find session|server exited/i.test(String(error));
}

/** Process names that could be Cursor's tool: the Node it runs on, or its other command. */
const RUNTIMES = new Set(['node', 'agent']);

/** Seconds a view may go without a terminal before cleanup takes it for a leftover. */
const VIEW_GRACE = 30;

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
    const full = this.args(args);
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

  /** Whether there is a tmux to run at all. Needs no server. */
  installed(): Promise<boolean> {
    return new Promise((resolve) => execFile(this.binary, ['-V'], (err) => resolve(!err)));
  }

  /** -u: without a UTF-8 locale, as on some SSH hosts, tmux would print tabs and symbols as "_". */
  private args(args: string[]): string[] {
    return ['-u', ...(this.socket ? ['-L', this.socket] : []), ...args];
  }

  /** Names the running server. Window ids start again at @0 when tmux restarts, so they only mean something with this. */
  async server(): Promise<string> {
    return (await this.run(['display-message', '-p', '#{pid}:#{start_time}'])).trim();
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
      `=${session}`, // "=": this exact name, or tmux would accept one that only starts with it
      '-F',
      '#{window_index}\t#{window_id}\t#{window_name}\t#{window_panes}\t#{pane_current_command}\t#{@tmuxtabs_state}\t#{@tmuxtabs_name}\t#{pane_in_mode}\t#{pane_tty}\t#{pane_current_path}\t#{pane_title}',
    ]);
    const rows = lines(out).map((line) => line.split('\t'));
    const cursor = await this.cursorIn(rows.filter((r) => RUNTIMES.has(r[4])).map((r) => r[8].replace('/dev/', '')));
    return rows.map((row) => {
      const [index, id, tmuxName, panes, process, state, custom, mode, tty, path, ...title] = row;
      const isCursor = cursor.has(tty.replace('/dev/', ''));
      const command = isCursor ? CURSOR : process;
      const named = isCursor && tmuxName === process ? CURSOR : tmuxName;
      // While you scroll up, tmux's automatic name is "[tmux]". Give the one it has otherwise.
      const name = named === '[tmux]' && Number(mode) > 0 ? command : named;
      return { index: Number(index), id, name, panes: Number(panes), command, state, custom, path: path ?? '', title: title.join(' ') };
    });
  }

  /** Which of these terminals have Cursor's tool in front. Runs nothing when there are none to ask about. */
  private cursorIn(ttys: string[]): Promise<Set<string>> {
    if (ttys.length === 0) {
      return Promise.resolve(new Set());
    }
    // ps fails when one of the terminals has just closed, but still lists the others.
    return new Promise((resolve) =>
      execFile('ps', ['-o', 'tty=,stat=,args=', '-t', ttys.join(',')], { encoding: 'utf8' }, (_err, stdout) => resolve(cursorTerminals(stdout ?? ''))),
    );
  }

  /** Creates a window in `session` and returns its id. `automatic`: tmux may rename it, which naming it turns off. */
  async newWindow(session: string, name?: string, cwd?: string, automatic = false): Promise<string> {
    const args = ['new-window', '-t', `=${session}:`, '-P', '-F', '#{window_id}'];
    if (name) {
      args.push('-n', name);
    }
    if (cwd) {
      args.push('-c', cwd);
    }
    if (automatic) {
      args.push(';', 'set-option', '-w', '-t', `=${session}:`, 'automatic-rename', 'on'); // the new window is the current one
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
   *
   * A view must never show another window, or keys meant for this one go there. When it moves
   * (tmux keys, or the window ending), tmux itself puts it back at once, or closes its terminal
   * if the window has gone.
   */
  async createView(group: string, view: string, windowId: string): Promise<void> {
    const at = `=${view}:`;
    const stay =
      `if-shell -F -t '${at}' '#{!=:#{window_id},${windowId}}' { ` +
      `if-shell -F -t '${at}' '#{W:#{?#{==:#{window_id},${windowId}},1,}}' ` +
      `{ select-window -t '${at}${windowId}' } { detach-client -s '=${view}' } }`;
    // One call, which stops at the first error: new-session alone would start an empty session if `group` had gone.
    const steps = [
      ['has-session', '-t', `=${group}`],
      ['new-session', '-d', '-t', `=${group}`, '-s', view],
      // Marks this session as ours, so cleanup never touches sessions the user made.
      ['set-option', '-t', at, VIEW_MARK, '1'],
      ['set-option', '-t', at, 'status', 'off'],
      ['select-window', '-t', `${at}${windowId}`],
      ['set-hook', '-t', at, 'session-window-changed', stay],
      ['set-hook', '-t', at, 'window-unlinked', stay],
    ];
    try {
      await this.run(steps.flatMap((step, i) => (i ? [';', ...step] : step)));
    } catch (e) {
      await this.killView(view).catch(() => undefined);
      throw e;
    }
  }

  /** The window each session is showing right now, by session name. */
  async currentWindows(): Promise<Map<string, string>> {
    const out = await this.run(['list-sessions', '-F', '#{session_name}\t#{window_id}']);
    return new Map(lines(out).map((line) => line.split('\t') as [string, string]));
  }

  async selectWindow(view: string, windowId: string): Promise<void> {
    await this.run(['select-window', '-t', `=${view}:${windowId}`]);
  }

  /**
   * Removes view sessions that we created and that no terminal is attached to. `keep` names
   * views of tabs that are open here: a terminal can take a while to connect to its view. Another
   * VS Code window's views get `grace` seconds for the same reason.
   */
  async cleanupViews(keep: ReadonlySet<string> = new Set(), grace = VIEW_GRACE): Promise<void> {
    const out = await this.run([
      'list-sessions',
      '-F',
      `#{session_name}\t#{session_attached}\t#{${VIEW_MARK}}\t#{session_created}\t#{session_group}`,
    ]).catch(() => '');
    for (const line of lines(out)) {
      const [name, attached, mark, created, group] = line.split('\t');
      const old = Date.now() / 1000 - Number(created) >= grace;
      if (mark === '1' && attached === '0' && old && !keep.has(name)) {
        // Not when its session can't be kept: that would stop the windows.
        if (await this.keepSession(name, group).catch(() => undefined)) {
          await this.killView(name);
        }
      }
    }
  }

  /**
   * The user's session that shares `view`'s windows. If it was ended elsewhere, its windows now
   * live only in our views and would stop with them, so it is started again as `name`.
   * Undefined when the view has gone too.
   */
  async keepSession(view: string, name: string): Promise<{ name: string; revived: boolean } | undefined> {
    const rows = await this.sessionRows();
    const group = rows.find((r) => r.name === view)?.group;
    if (!group) {
      return undefined;
    }
    const users = rows.filter((r) => !r.ours && r.group === group);
    const user = users.find((r) => r.name === name) ?? users[0]; // a different name: it was renamed
    if (user) {
      return { name: user.name, revived: false };
    }
    await this.run(['new-session', '-d', '-t', `=${view}`, '-s', name]);
    return { name, revived: true };
  }

  /** Every session except our own view helpers. */
  async userSessions(): Promise<string[]> {
    return (await this.sessionRows()).filter((r) => !r.ours).map((r) => r.name);
  }

  /** The user's sessions, with what is known about each. */
  async sessions(): Promise<TmuxSession[]> {
    const rows = await this.sessionRows();
    return rows.filter((r) => !r.ours).map(({ name, folder, path, group }) => ({
      name,
      folder,
      path,
      viewers: rows.filter((r) => r.ours && r.attached && group && r.group === group).map((r) => r.name),
    }));
  }

  /** Records which project folder a session is for, so another folder of the same name doesn't take it. */
  async setFolder(session: string, folder: string): Promise<void> {
    await this.run(['set-option', '-t', `=${session}:`, FOLDER_MARK, folder]);
  }

  private async sessionRows(): Promise<{ name: string; ours: boolean; group: string; attached: boolean; folder: string; path: string }[]> {
    const out = await this.run([
      'list-sessions',
      '-F',
      `#{session_name}\t#{${VIEW_MARK}}\t#{session_group}\t#{session_attached}\t#{${FOLDER_MARK}}\t#{session_path}`,
    ]).catch(() => '');
    return lines(out).map((line) => {
      const [name, mark, group, attached, folder, path] = line.split('\t');
      return { name, ours: mark === '1', group: group ?? '', attached: Number(attached) > 0, folder: folder ?? '', path: path ?? '' };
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
      await this.run(['kill-session', '-t', `=${view}`]);
    } catch (e) {
      // Already gone (destroy-unattached ran first). Nothing to do.
      if (!/can't find session/i.test(String(e))) {
        throw e;
      }
    }
  }

  /** Arguments for a terminal that attaches to a view session. */
  attachArgs(view: string): string[] {
    return this.args(['attach-session', '-t', `=${view}`]);
  }
}

function lines(out: string): string[] {
  return out.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
}
