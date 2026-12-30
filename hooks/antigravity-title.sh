#!/bin/sh
# Antigravity runs this to set its terminal title. tmux Tabs shows the name after "AG | " on the tab.
# Needs jq, which recent macOS includes.
exec jq -r 'if (.conversation_title // "") != "" then "AG | " + .conversation_title else "Antigravity" end'
