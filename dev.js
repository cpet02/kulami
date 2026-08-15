// One-command offline dev loop: starts the local server and opens it in
// the default browser. No wrangler, no deploy, no network beyond
// localhost — meant for testing a feature branch in isolation.
//
//   node dev.js            start server, open browser
//   node dev.js --no-open  start server only (e.g. testing from a phone
//                          on the same LAN — server.js already prints
//                          that address)
//
// Also runs the full offline test suite first (selfplay + nettest +
// opttest + customboard) and refuses to open the browser if any fail —
// catches a broken branch before you waste time clicking through it.

import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const noOpen = process.argv.includes('--no-open');
const skipTests = process.argv.includes('--skip-tests');

function run(script) {
  console.log(`\n▶ ${script}`);
  const r = spawnSync('node', [script], { cwd: __dirname, stdio: 'inherit' });
  return r.status === 0;
}

async function main() {
  if (!skipTests) {
    console.log('Running offline test suite before starting the server…\n');
    const suite = ['selfplay.js', 'nettest.js', 'opttest.js', 'customboard.test.js'];
    for (const script of suite) {
      if (!run(join(__dirname, script))) {
        console.error(`\n✗ ${script} failed — fix it before testing in the browser.`);
        console.error('  (skip with: node dev.js --skip-tests)');
        process.exit(1);
      }
    }
    console.log('\n✓ all offline tests passed\n');
  }

  const srv = spawn('node', ['server.js'], { cwd: __dirname, stdio: 'inherit' });

  process.on('SIGINT', () => { srv.kill(); process.exit(0); });
  process.on('exit', () => srv.kill());

  if (!noOpen) {
    setTimeout(() => {
      const url = 'http://localhost:3000';
      // Windows: 'start' is a cmd.exe builtin, not its own executable —
      // spawn() must go through the shell to resolve it, and the empty ''
      // first arg stops `start` from treating the URL as a window title.
      // macOS/Linux: 'open'/'xdg-open' are real executables, no shell needed.
      try {
        if (process.platform === 'win32') {
          spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', shell: true }).unref();
        } else {
          const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
          spawn(opener, [url], { detached: true, stdio: 'ignore' }).unref();
        }
      } catch { /* headless box, e.g. CI or a container — server.js already printed the URL */ }
    }, 500);
  }
}

main();
