import * as path from 'path';

// Runs inside the VS Code test host. Loads the *.suite.js file that run.ts names with mocha.
export function run(): Promise<void> {
  const Mocha = require('mocha');
  const mocha = new Mocha({ ui: 'tdd', color: true, timeout: 30000 });
  mocha.addFile(path.join(__dirname, process.env.TMUXTABS_SUITE!));
  return new Promise((resolve, reject) => {
    mocha.run((failures: number) => (failures > 0 ? reject(new Error(`${failures} test(s) failed`)) : resolve()));
  });
}
