#!/bin/sh
# Claude Code hook: records on the tmux window what Claude is doing, so its tab can show a badge.
# Usage: claude-state.sh working|waiting|done|clear. Prints nothing and never fails Claude.
[ -n "$TMUX_PANE" ] || exit 0
PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
if [ "$1" = clear ]; then
  tmux set-option -w -u -t "$TMUX_PANE" @tmuxtabs_state >/dev/null 2>&1
else
  tmux set-option -w -t "$TMUX_PANE" @tmuxtabs_state "$1" >/dev/null 2>&1
fi
exit 0
