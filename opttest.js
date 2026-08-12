// Verifies the host's board / first-move settings are actually honoured.
import { spawn } from 'child_process';
import WebSocket from 'ws';
import layouts from './layouts.json' with { type: 'json' };
import { fileURLToPath } from 'url';
import { dirname } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));

const srv = spawn('node', ['server.js'], { cwd: __dirname });
const sig = p => p.map(x => `${x.r},${x.c},${x.h},${x.w}`).sort().join('|');

function trial(opts) {
  return new Promise(res => {
    const A = new WebSocket('ws://localhost:3000');
    const B = new WebSocket('ws://localhost:3000');
    A.on('message', raw => {
      const m = JSON.parse(raw);
      if (m.type === 'created') B.send(JSON.stringify({ type: 'join', code: m.code }));
      if (m.type === 'state') {
        const panels = Object.values(m.state.panels);
        res({ turn: m.state.turn, level: m.level, panelSig: sig(panels) });
        A.close(); B.close();
      }
    });
    A.on('open', () => setTimeout(() => A.send(JSON.stringify({ type: 'create', ...opts })), 80));
  });
}

setTimeout(async () => {
  let r = await trial({ level: 2, boardIndex: 7, firstColour: 'black' });
  console.log('board 7 + black first:',
    r.panelSig === sig(layouts[7].panels) ? 'board OK' : 'BOARD WRONG',
    r.turn === 'black' ? '| first OK' : '| FIRST WRONG',
    r.level === 2 ? '| level OK' : '| LEVEL WRONG');

  r = await trial({ level: 1, boardIndex: 200, firstColour: 'red' });
  console.log('board 200 + red first:',
    r.panelSig === sig(layouts[200].panels) ? 'board OK' : 'BOARD WRONG',
    r.turn === 'red' ? '| first OK' : '| FIRST WRONG');

  // random board should vary across deals
  const seen = new Set();
  for (let i = 0; i < 12; i++) {
    const x = await trial({ level: 0, boardIndex: -1, firstColour: 'random' });
    seen.add(x.panelSig);
  }
  console.log(`random board: ${seen.size} distinct layouts across 12 deals`);

  // out-of-range index must fall back to random, not crash
  r = await trial({ level: 0, boardIndex: 9999, firstColour: 'nonsense' });
  console.log('bad input handled:', r.turn === 'red' || r.turn === 'black' ? 'OK' : 'FAIL');

  srv.kill(); process.exit(0);
}, 600);
