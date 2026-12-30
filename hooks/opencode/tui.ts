// OpenCode terminal plugin for tmux Tabs badges. It runs in the terminal UI, not the shared
// OpenCode server, because only the UI knows which tmux pane it is in.
import { execFile } from "node:child_process"
import { homedir } from "node:os"
import { join } from "node:path"
import { Plugin } from "@opencode/plugin/tui"

const script = join(homedir(), ".tmuxtabs", "claude-state.sh")

export default Plugin.define({
  id: "tmux-tabs.status",
  setup(context) {
    let last = "clear"
    // One write at a time, so a quick "working" can't land after the "done" that followed it.
    let queue = Promise.resolve()
    const report = (state: string) => {
      if (state === last) return
      last = state
      queue = queue.then(() => new Promise<void>((done) => execFile(script, [state], () => done())))
    }
    execFile(script, ["clear"], () => {})

    const stop = context.data.listen(({ details }: any) => {
      const data = details.data ?? {}
      const sessionID: string | undefined = data.sessionID ?? data.form?.sessionID
      // The server is shared, so ignore sessions this terminal is not showing.
      const route: any = context.ui.router.current()
      if (!sessionID || route?.type !== "session") return
      const own = sessionID === route.sessionID
      // A subagent's permission prompt also blocks this terminal.
      if (!own && context.data.session.root(sessionID) !== route.sessionID) return

      const type: string = details.type
      if (type === "permission.asked" || type === "form.created") report("waiting")
      else if (type === "permission.replied" || type === "form.replied" || type === "form.cancelled") report("working")
      else if (own && type === "session.execution.started") report("working")
      else if (own && (type === "session.execution.succeeded" || type === "session.execution.failed")) report("done")
      else if (own && type === "session.execution.interrupted") report("clear")
    })

    return () => {
      stop()
      report("clear")
    }
  },
})
