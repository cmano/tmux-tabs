import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { downloadAndUnzipVSCode, runTests } from '@vscode/test-electron';

// Downloads a VS Code build (cached in .vscode-test/) and runs each suite in a window of its own, side by side.
// Uses a private tmux server and a scratch state folder, so myapp and ~/.tmuxtabs are never touched.
async function runSuite(file: string, vscodeExecutablePath: string): Promise<void> {
  const name = file.replace('.suite.js', '');
  const root = path.resolve(__dirname, '..', '..');
  const scratch = path.join(root, '.tmp', 'vscode-tests');
  // A new folder per run: a saved hidden list from an earlier run would hide a tab this run expects.
  const stateDir = path.join(scratch, `state-${name}-${Date.now()}`);
  const workspace = path.join(scratch, name, 'workspace');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });

  await runTests({
    vscodeExecutablePath,
    extensionDevelopmentPath: root,
    extensionTestsPath: path.join(__dirname, 'index'),
    // In the temp folder: a socket goes in there, and from a worktree the project's own path is over its length limit.
    launchArgs: [workspace, '--disable-extensions', `--user-data-dir=${fs.mkdtempSync(path.join(os.tmpdir(), 'tt-'))}`],
    extensionTestsEnv: {
      TMUXTABS_SOCKET: `tmuxtabs-vstest-${name}-${process.pid}`,
      TMUXTABS_STATE_DIR: stateDir,
      TMUXTABS_SUITE: file,
    },
  });
}

async function main(): Promise<void> {
  const vscodePath = await downloadAndUnzipVSCode();
  const suites = fs.readdirSync(__dirname).filter((f) => f.endsWith('.suite.js') && f.includes(process.argv[2] ?? '')); // e.g. `run.js drop` for one
  const results = await Promise.allSettled(suites.map((file) => runSuite(file, vscodePath)));
  const failed = results.flatMap((r, i) => (r.status === 'rejected' ? [`${suites[i]}: ${r.reason}`] : []));
  if (failed.length > 0) {
    throw new Error(failed.join('\n'));
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
