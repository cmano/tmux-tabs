#!/bin/sh
# Hook for Claude Code, Codex, Antigravity and OpenCode: records on the tmux window what the tool is
# doing, so its tab can show a badge.
# Usage: claude-state.sh working|waiting|done|clear [json|stop]
# The second word is for tools that expect a JSON reply: "stop" lets Antigravity finish. Never fails the tool.
case "$2" in
  json) echo '{}' ;;
  stop) echo '{"decision":""}' ;;
esac
[ -n "$TMUX_PANE" ] || exit 0
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
if [ "$1" = clear ]; then
  tmux set-option -w -u -t "$TMUX_PANE" @tmuxtabs_state >/dev/null 2>&1
else
  tmux set-option -w -t "$TMUX_PANE" @tmuxtabs_state "$1" >/dev/null 2>&1
fi
exit 0
