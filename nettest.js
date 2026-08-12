import { spawn } from 'child_process';
import WebSocket from 'ws';
import * as G from './game.js';
import { fileURLToPath } from 'url';
import { dirname } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));

const srv = spawn('node', ['server.js'], { cwd: __dirname });
srv.stderr.on('data', d => console.error('SRV', d.toString()));

setTimeout(async () => {
  const A = new WebSocket('ws://localhost:3000');
  const B = new WebSocket('ws://localhost:3000');
  const st = { A: null, B: null };
  const col = { A: null, B: null };
  const seqs = { A: 0, B: 0 };
  let moves = 0, code = null, done = false;
  const sentAtSeq = { A: -1, B: -1 };   // never send twice for the same seq

  const send = (ws, m) => ws.send(JSON.stringify(m));

  function tryMove(who) {
    const ws = who === 'A' ? A : B;
    const s = st[who];
    if (!s || s.over || done) return;
    if (s.turn !== col[who]) return;
    if (sentAtSeq[who] === seqs[who]) return;   // already moved for this state
    sentAtSeq[who] = seqs[who];
    const legal = G.legalMoves(s);
    if (!legal.length) return;
    const m = legal[Math.floor(Math.random() * legal.length)];
    // verify the rule constraints hold on the client's own view
    const last = G.lastMove(s);
    if (last && m.r !== last.r && m.c !== last.c) throw new Error('row/col violated');
    if (G.blockedPanels(s).has(s.cells[m.r * s.cols + m.c].panelId))
      throw new Error('off-limits panel violated');
    send(ws, { type: 'move', r: m.r, c: m.c, seq: seqs[who] });
    moves++;
  }

  function handler(who) {
    return raw => {
      const msg = JSON.parse(raw);
      if (msg.type === 'created') { code = msg.code; send(B, { type: 'join', code }); return; }
      if (msg.type === 'error') { console.log(`  ${who} error:`, msg.message); return; }
      if (msg.type !== 'state') return;
      st[who] = msg.state; seqs[who] = msg.seq; col[who] = msg.yourColour;

      if (msg.state.over && !done) {
        done = true;
        const sc = G.score(msg.state, msg.level);
        console.log(`game finished after ${moves} moves`);
        console.log(`  A=${col.A} B=${col.B}`);
        console.log(`  red ${sc.total.red} — black ${sc.total.black} -> ${sc.winner}`);
        const placed = msg.state.cells.filter(c => c && c.marble).length;
        console.log(`  marbles placed: ${placed} (moves ${moves})`);
        if (placed !== moves) { console.error('MISMATCH'); process.exit(1); }
        // let the other client process the same broadcast, then compare
        setTimeout(() => {
          if (JSON.stringify(st.A) !== JSON.stringify(st.B)) {
            console.error('CLIENTS DESYNCED'); process.exit(1);
          }
          console.log('  both clients hold identical state');

          // server must reject a move onto an occupied cell
          const occ = msg.state.cells.findIndex(c => c && c.marble);
          send(A, { type: 'move', r: Math.floor(occ / msg.state.cols), c: occ % msg.state.cols, seq: seqs.A });
          // and must reject a stale seq
          send(B, { type: 'move', r: 0, c: 0, seq: 999 });
          setTimeout(() => { srv.kill(); process.exit(0); }, 400);
        }, 150);
        return;
      }
      setTimeout(() => tryMove(who), 1);
    };
  }

  A.on('message', handler('A'));
  B.on('message', handler('B'));
  A.on('open', () => setTimeout(() => send(A, { type: 'create', level: 2 }), 100));

  setTimeout(() => { console.error('TIMEOUT'); srv.kill(); process.exit(1); }, 20000);
}, 600);
