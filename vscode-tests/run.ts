import * as fs from 'fs';
import * as path from 'path';
import { runTests } from '@vscode/test-electron';

// Downloads a VS Code build (cached in .vscode-test/) and runs the suites inside it.
// Uses a private tmux server and a scratch state folder, so myapp and ~/.tmuxtabs are never touched.
async function main(): Promise<void> {
  const root = path.resolve(__dirname, '..', '..');
  const scratch = path.join(root, '.tmp', 'vscode-tests');
  // A new folder per run: a saved hidden list from an earlier run would hide a tab this run expects.
  const stateDir = path.join(scratch, `state-${Date.now()}`);
  const workspace = path.join(scratch, 'workspace');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  await runTests({
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(__dirname, 'index'),
    launchArgs: [workspace, '--disable-extensions'],
    extensionTestsEnv: {
      TMUXTABS_SOCKET: `tmuxtabs-vstest-${process.pid}`,
      TMUXTABS_STATE_DIR: stateDir,
    },
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
