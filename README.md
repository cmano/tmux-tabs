# tmux Tabs

Use VS Code as the window manager for tmux. Each tmux window is an editor tab, so you split panes,
drag tabs and resize the way you already do in VS Code, while tmux keeps everything running after
you close the window, reload, or go home.

## What you get

- **One tab per tmux window.** Closing a tab only detaches; the window keeps running.
- **Panes and tabs from VS Code.** Double-click a tab to widen its pane, and again to even them out.
- **A side panel** listing every tmux session and window. Click to open, attach, rename or kill.
- **Saved layout.** Attach again and your tabs return to their panes, in order.
- **AI tool tabs.** Claude Code, Codex, OpenCode and Antigravity get their own icon and name.
- **Status badges** (optional): working, waiting for you, or done.

## Requirements

- VS Code 1.90 or newer
- tmux (`brew install tmux` or your package manager). Tested with tmux 3.8a.
- macOS. Linux should work but hasn't been tested. Windows isn't supported directly; connect to a
  Linux or macOS machine with Remote-SSH.

## Install

With the packaged file (`tmux-tabs-<version>.vsix`):

```sh
code --install-extension tmux-tabs-<version>.vsix
```

Or in VS Code: **Extensions** view, **...** menu, **Install from VSIX...**

From source (needs Node.js 22 or newer):

```sh
git clone https://github.com/cmano/tmux-tabs.git
cd tmux-tabs
npm install
npm run package
code --install-extension tmux-tabs-*.vsix
```

A VSIX install doesn't update itself. Install the new file to upgrade.

## Use

1. Open a project folder and click the **tmux Tabs** icon on the left rail.
2. Click a session to attach, or **+** to start one named after the folder.
3. Add tabs with the terminal button at the top right of the editor.

After reloading or reopening VS Code, click the session again to reattach.

If tmux itself restarts, start the session again under the same name. Its tabs return to their places,
matched by window name.

If the session is ended outside VS Code (`tmux kill-session`) while its tabs are open, its windows
keep running and the session is started again, with a message. Use the trash icon to end it for good.

| To | Do this |
|---|---|
| Detach one tab | Close it, or right-click it and choose **tmux: Detach** |
| Detach everything | The plug icon on the attached session |
| Reopen a closed tab | Click it in the panel (it says *closed*) |
| Rename a tab | Right-click, **tmux: Rename**, or the pencil in the panel. Empty returns to automatic names |
| Kill a window or session | The trash icon in the panel. It asks first, and can't be undone |
| Turn tmux split panes into tabs | **tmux Tabs: Split panes into tabs** |

Right-click menus can't tell tmux tabs from ordinary terminals, so the **tmux:** entries show on
both. On an ordinary terminal they do nothing but tell you so. tmux tabs have a green bar on their
icon (Claude tabs use the Claude logo).

## Settings

| Setting | Default | Use |
|---|---|---|
| `tmuxtabs.tmuxPath` | found automatically | Full path to tmux, if it isn't in `/opt/homebrew/bin`, `/usr/local/bin` or `/usr/bin` |
| `tmuxtabs.socket` | default server | A tmux socket name (`tmux -L`) |

The extension also makes double-clicking a tab expand its pane
(`workbench.editor.doubleClickTabToToggleEditorGroupSizes`). Your own setting wins.

Layouts are saved in `~/.tmuxtabs/` on the machine running tmux. With a session open in two VS Code
windows, the one you are using saves its layout.

## From another computer

tmux keeps running on your main machine, and you connect to it with VS Code's Remote-SSH.

1. On the main machine, allow SSH (macOS: **System Settings > General > Sharing > Remote Login**).
   Away from your home network, use a VPN such as Tailscale rather than opening SSH to the internet.
2. On the other computer, install the **Remote - SSH** extension and connect.
3. Install tmux Tabs in that remote window, so it runs next to tmux.
4. Attach as usual.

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

MIT. Claude Code, Codex, OpenCode and Antigravity belong to their owners; this project isn't
affiliated with or endorsed by any of them, or by the tmux project.
