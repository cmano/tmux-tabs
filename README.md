# tmux Tabs

Use VS Code as the window manager for tmux. Each tmux window is an editor tab, so you split panes,
drag tabs and resize the way you already do in VS Code, while tmux keeps everything running after
you close the window, reload, or go home.

## What you get

- **One tab per tmux window.** Closing a tab only detaches; the window keeps running.
- **Panes and tabs from VS Code.** Drag a tab to another pane, or split
  with ⌘\. Double-click a tab to widen its pane, and again to even them out.
- **A place to drop files.** Drop them on the panel and their paths are typed into the tab in front.
  Over SSH they're copied across first (not tested yet).
- **A side panel** with a card for every tmux session and window. Click to open or attach. Point at a card to rename or kill.
- **Saved layout.** Your tabs return to their panes, in order, when you reload or attach again.
- **AI tool tabs.** Claude Code, Codex, Copilot, Grok Build, OpenCode and Antigravity get their own icon,
  and the tab shows the session's name (`/rename` in the tool changes it).
- **Status badges** (optional): working, waiting for you, or done.

## Requirements

- VS Code 1.90 or newer
- tmux (`brew install tmux` or your package manager). Tested with tmux 3.8a.
- macOS. Linux should work but hasn't been tested. Windows isn't supported directly; connect to a
  Linux or macOS machine with Remote-SSH.

## Install

1. Install tmux if you don't have it: `brew install tmux`
2. Open the [latest release](https://github.com/cmano/tmux-tabs/releases/latest). Under **Assets**, below
   the notes, click the file ending in `.vsix` to download it.
3. In VS Code, press ⌘⇧P (Ctrl+Shift+P on Linux), run **Extensions: Install from VSIX...** and pick the
   file.

Or install the downloaded file from a terminal:

```sh
code --install-extension ~/Downloads/tmux-tabs-<version>.vsix
```

From source (needs Node.js 22 or newer):

```sh
git clone https://github.com/cmano/tmux-tabs.git
cd tmux-tabs
npm install
npm run package
code --install-extension tmux-tabs-*.vsix
```

It doesn't update itself. To upgrade, download the newer release and install it the same way.

## Use

**Closing a tab is safe:** its window keeps running in tmux. **Killing** a window ends what runs in it,
and always asks first.

1. Open a project folder and click the **tmux Tabs** icon on the left rail.
2. Click a session to attach, or **+** to start one named after the folder.
3. Add tabs with the terminal button at the top right of the editor, and panes with the split button
   beside it. You can also drag a tab to the edge of the editor to make a pane.

After reloading or reopening VS Code, the session you were attached to comes back by itself if it is
still running. **Detach all** stops that until you attach again.

| To | Do this |
|---|---|
| Open a tab in a new pane | The split button, or ⌘\ (Ctrl+Shift+5 on Windows and Linux) |
| Close one tab, leaving it running | Close it, or right-click it and choose **tmux: Detach** |
| Close all of them, leaving them running | The plug icon on the attached session |
| Reopen a closed tab | Click it in the panel (it says *closed, still running*) |
| Rename a tab | Right-click the tab, **tmux: Rename**; or point at its card in the panel and click the pencil, or press F2. Empty returns to automatic names |
| Kill a window or session | Point at its card in the panel and click the trash icon, or press Delete (⌘⌫ on a Mac). The card asks first. It can't be undone |
| Turn tmux split panes into tabs | **tmux Tabs: Split panes into tabs** |

VS Code's own **Rename...** works too: the name you type becomes the tmux name. To go back to automatic
names, use **tmux: Rename** and leave it empty.

### In a tab

- **Shift+Enter** adds a line in Claude Code and similar tools, as Option+Enter does. It sends Escape
  then Enter, so in vim it also leaves insert mode. To turn it off, remove the `shift+enter` entry for
  tmux tabs in Keyboard Shortcuts.
- **Scrolling up** pauses the view while new output arrives. Scroll to the bottom or press `q` to
  return to typing.
- **Copying** follows your tmux settings. With tmux's mouse mode on, dragging copies as soon as you let go.
- **Typing `exit`** closes the tab and ends its window, like any terminal.

### Dropping files

Drop files on **Drop files** in the tmux Tabs panel. If the panel is closed, hold the files over its
icon for a second and it opens.

- The paths are typed into the tmux tab in front, without Enter, and copied so you can paste them elsewhere.
- Over SSH, the files are first copied to the other computer, into `~/.tmuxtabs/files`. Copies are
  deleted a week after you last used them. Folders can't be copied. This part hasn't been tested over a
  real SSH connection yet.
- With no SSH, the file is used where it is. Only temporary ones, like a screenshot's thumbnail, are copied.
- **Recent files** are listed below, with a small picture for images. Click one to open it. Point at it
  to insert its path into the tab in front, copy the path, or take it off the list.
- **Paste a screenshot** there uses the picture on your clipboard, with no need to save it first.

Dropping a file straight on a tab still works on your own computer, but over SSH it types a path the
other computer doesn't have.

### Sessions

- **Two folders with the same name** get a session each. The second takes its parent folder's name
  too, such as `work-app`.
- **If tmux itself restarts**, start the session again under the same name. Its tabs return to their
  places, matched by window name. Killing a session from the panel forgets its layout.
- **If a session is ended outside VS Code** (`tmux kill-session`) while its tabs are open, its windows
  keep running and the session is started again, with a message. Use the trash icon to end it for good.
- **Two VS Code windows** can show the same session. Each has its own tabs, and the one you are using
  saves the layout.
- **Sessions named `tmuxtabs-...`** in `tmux ls` are how each tab shows its own window. They go when
  the tabs close, and killing one doesn't end your work.

Right-click menus can't tell tmux tabs from ordinary terminals, so the **tmux:** entries show on
both. On an ordinary terminal they do nothing but tell you so. tmux tabs have a green bar on their
icon (Claude tabs use the Claude logo). In light themes they have a green terminal icon instead,
because VS Code replaces a tab's own artwork there.

## Settings

| Setting | Default | Use |
|---|---|---|
| `tmuxtabs.tmuxPath` | found automatically | Full path to tmux, if it isn't in `/opt/homebrew/bin`, `/usr/local/bin` or `/usr/bin` |
| `tmuxtabs.socket` | default server | A tmux socket name (`tmux -L`) |

The extension also lets ⌘\ reach VS Code from a terminal, through
`terminal.integrated.commandsToSkipShell`. If you set that yourself, add `tmuxtabs.splitRight` to it.

Layouts are saved in `~/.tmuxtabs/` on the machine running tmux.

## From another computer

tmux keeps running on your main machine, and you connect to it with VS Code's Remote-SSH.

1. On the main machine, allow SSH (macOS: **System Settings > General > Sharing > Remote Login**).
   Away from your home network, use a VPN such as Tailscale rather than opening SSH to the internet.
2. On the other computer, install the **Remote - SSH** extension and connect.
3. Install tmux Tabs in that remote window, so it runs next to tmux.
4. Attach as usual.

Using tmux Tabs over Remote-SSH hasn't been tested yet, including [dropping files](#dropping-files).
If something doesn't work, please open an issue.

The main machine must stay awake. A sleeping or lid-closed laptop pauses your work.

## Badges (optional)

Tabs can show `●` working, `!` waiting for you and `✓` done. Each tool reports this through its own
hooks, and the badge goes when the tool quits. From a clone of this repo, first copy the script they all use:

```sh
mkdir -p ~/.tmuxtabs && cp hooks/claude-state.sh ~/.tmuxtabs/
```

### Claude Code

Add these to `~/.claude/settings.json`, keeping any hooks you already have:

```json
{
  "hooks": {
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "~/.tmuxtabs/claude-state.sh working" }] }],
    "PostToolUse": [{ "hooks": [{ "type": "command", "command": "~/.tmuxtabs/claude-state.sh working" }] }],
    "Notification": [{ "matcher": "permission_prompt|elicitation_dialog", "hooks": [{ "type": "command", "command": "~/.tmuxtabs/claude-state.sh waiting" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "~/.tmuxtabs/claude-state.sh done" }] }],
    "SessionEnd": [{ "hooks": [{ "type": "command", "command": "~/.tmuxtabs/claude-state.sh clear" }] }]
  }
}
```

Restart Claude sessions that were already open.

### Codex

Nothing to set up. The badge comes from the tab title Codex sets, so it stops working if you turn
that title off in Codex's settings.

### GitHub Copilot

```sh
mkdir -p ~/.copilot/hooks && cp hooks/copilot-hooks.json ~/.copilot/hooks/tmux-tabs.json
```

Restart Copilot sessions that were already open.

### Grok Build (formerly Cursor's CLI)

Grok reads Claude Code's hooks too, so if you added those there is nothing more to do. If you don't
use Claude Code, put the same JSON in `~/.grok/hooks/tmux-tabs.json`.

- Working and done are tested. `!` should appear when Grok asks permission, but that hasn't been confirmed.
- Grok may say "Hooks loaded with errors" if your Claude hooks use `async`. It runs them anyway.

### Antigravity

Copy `hooks/antigravity-hooks.json` to `~/.gemini/config/hooks.json` (merge it if you already have
one). `!` appears only when the agent asks you a question, because Antigravity has no hook for its
permission prompts.

To put the conversation name on the tab, also copy the title script:

```sh
cp hooks/antigravity-title.sh ~/.tmuxtabs/
```

and add this to `~/.gemini/antigravity-cli/settings.json`, then restart `agy`:

```json
"title": { "type": "command", "command": "~/.tmuxtabs/antigravity-title.sh" }
```

### OpenCode (version 2)

```sh
mkdir -p ~/.config/opencode/tmux-tabs-status && cp hooks/opencode/tui.ts ~/.config/opencode/tmux-tabs-status/
```

Then add the folder to `~/.config/opencode/cli.json`:

```json
{ "plugins": ["./tmux-tabs-status"] }
```

## Development

```sh
npm test              # unit and tmux tests
npm run test:vscode   # tests inside a real VS Code (downloads it the first time)
```

Both use a private tmux server, so your own sessions aren't touched. Press F5, or run
`code --extensionDevelopmentPath="$PWD"`, to try changes.

## License

MIT. Claude Code, Codex, Copilot, Grok Build, OpenCode and Antigravity belong to their owners; this project isn't
affiliated with or endorsed by any of them, or by the tmux project.
