import * as fs from 'fs';
import * as path from 'path';

// Runs inside the VS Code test host. Loads every *.suite.js next to this file with mocha.
export function run(): Promise<void> {
  const Mocha = require('mocha');
  const mocha = new Mocha({ ui: 'tdd', color: true, timeout: 30000 });
  for (const file of fs.readdirSync(__dirname)) {
    if (file.endsWith('.suite.js')) {
      mocha.addFile(path.join(__dirname, file));
    }
  }
  return new Promise((resolve, reject) => {
    mocha.run((failures: number) => (failures > 0 ? reject(new Error(`${failures} test(s) failed`)) : resolve()));
  });
}
