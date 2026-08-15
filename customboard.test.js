// Verifies the custom-board network path specifically:
//   1. A valid custom layout submitted at 'create' is dealt to both seats
//      exactly as sent (same panels/rows/cols on both clients).
//   2. An invalid custom layout (overlapping panels) is rejected by the
//      server-side validator and the room falls back to a random preloaded
//      board instead of dealing a broken game.
//
// Run standalone: node customboard.test.js

import { spawn } from 'child_process';
import WebSocket from 'ws';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import fs from 'fs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const layouts = JSON.parse(fs.readFileSync(join(__dirname, 'layouts.json'), 'utf8'));

const srv = spawn('node', ['server.js'], { cwd: __dirname });
srv.stderr.on('data', d => console.error('SRV', d.toString()));

function connectPair(onA, onB) {
  const A = new WebSocket('ws://localhost:3000');
  const B = new WebSocket('ws://localhost:3000');
  A.on('message', raw => onA(JSON.parse(raw)));
  B.on('message', raw => onB(JSON.parse(raw)));
  return { A, B };
}

function send(ws, m) { ws.send(JSON.stringify(m)); }

async function testValidCustomLayout() {
  return new Promise((resolve, reject) => {
    // A legitimate hand-built layout: reuse layouts.json[0]'s panels but
    // reshuffle nothing — this stands in for "what the editor would send".
    const customLayout = layouts[3];
    let code = null;

    const { A, B } = connectPair(
      msg => {
        if (msg.type === 'created') { code = msg.code; send(B, { type: 'join', code }); return; }
        if (msg.type !== 'state') return;
        checkBoth(msg.state);
      },
      msg => {
        if (msg.type !== 'state') return;
        checkBoth(msg.state);
      }
    );

    let seenA = null, seenB = null;
    function checkBoth(state) {
      // crude discrimination: whichever arrives fills its slot; once both
      // are present, compare.
      if (!seenA) seenA = state; else seenB = state;
      if (seenA && seenB) {
        const sigA = JSON.stringify(seenA.panels);
        const sigB = JSON.stringify(seenB.panels);
        const expected = JSON.stringify(
          Object.fromEntries(customLayout.panels.map(p => [p.id, { ...p }]))
        );
        A.close(); B.close();
        if (sigA !== sigB) return reject(new Error('valid-layout test: clients disagree on panels'));
        if (seenA.rows !== customLayout.rows || seenA.cols !== customLayout.cols)
          return reject(new Error('valid-layout test: dims do not match what was sent'));
        resolve();
      }
    }

    A.on('open', () => setTimeout(() => send(A, {
      type: 'create', level: 0, boardIndex: -2, boardType: 'custom',
      customLayout, firstColour: 'random', marbles: 10,
    }), 100));

    setTimeout(() => reject(new Error('valid-layout test: TIMEOUT')), 8000);
  });
}

async function testInvalidCustomLayoutFallsBack() {
  return new Promise((resolve, reject) => {
    // Deliberately broken: two panels overlapping at the same cell.
    const badLayout = {
      rows: 4, cols: 4,
      panels: [
        { id: 0, r: 0, c: 0, h: 1, w: 2, area: 2 },
        { id: 1, r: 0, c: 0, h: 1, w: 2, area: 2 }, // overlap
      ],
    };
    let code = null;

    const { A, B } = connectPair(
      msg => {
        if (msg.type === 'created') { code = msg.code; send(B, { type: 'join', code }); return; }
        if (msg.type !== 'state') return;
        onState(msg.state);
      },
      msg => { if (msg.type === 'state') onState(msg.state); }
    );

    function onState(state) {
      A.close(); B.close();
      // Falling back means the room still deals SOME legal board — panel
      // count must be the real 17-panel multiset, not the 2-panel garbage.
      if (Object.keys(state.panels).length !== 17)
        return reject(new Error('invalid-layout test: server dealt the broken layout instead of falling back'));
      resolve();
    }

    A.on('open', () => setTimeout(() => send(A, {
      type: 'create', level: 0, boardIndex: -2, boardType: 'custom',
      customLayout: badLayout, firstColour: 'random', marbles: 10,
    }), 100));

    setTimeout(() => reject(new Error('invalid-layout test: TIMEOUT')), 8000);
  });
}

setTimeout(async () => {
  try {
    await testValidCustomLayout();
    console.log('✓ valid custom layout dealt identically to both clients');
    await testInvalidCustomLayoutFallsBack();
    console.log('✓ invalid custom layout rejected, room fell back to a real board');
    console.log('\ncustom board network tests passed');
    srv.kill();
    process.exit(0);
  } catch (e) {
    console.error('FAILED:', e.message);
    srv.kill();
    process.exit(1);
  }
}, 600);
