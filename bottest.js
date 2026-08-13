// Bot-vs-bot benchmark. Node only — never shipped to the client.
//
//   node bottest.js                 round-robin, all 5 difficulties
//   node bottest.js 5 3 100         100 games, difficulty 5 vs difficulty 3
//   node bottest.js --speed         per-move timing across real layouts
//
// Colours are swapped every other game and the board is drawn at random from
// layouts.json, so neither side gets a systematic first-move or shape edge.

import * as G from './game.js';
import * as B from './bot.js';
import layouts from './layouts.json' with { type: 'json' };

const LEVEL = 1; // scoring level the bots play and are judged at

function playGame(diffRed, diffBlack, layout, first) {
  let s = G.createState(layout, first);
  let guard = 0;
  while (!s.over && guard++ < 500) {
    const d = s.turn === G.RED ? diffRed : diffBlack;
    const m = B.chooseMove(s, LEVEL, d);
    if (!m) break;
    s = G.applyMove(s, m.r, m.c);
  }
  return G.score(s, LEVEL);
}

// Returns results from A's perspective, where A plays Red on even games.
function match(diffA, diffB, games) {
  let wins = 0, losses = 0, ties = 0, marginSum = 0;
  const t0 = Date.now();

  for (let i = 0; i < games; i++) {
    const layout = layouts[Math.floor(Math.random() * layouts.length)];
    const first = i % 2 ? G.RED : G.BLACK;
    const aIsRed = i % 2 === 0;

    const sc = aIsRed
      ? playGame(diffA, diffB, layout, first)
      : playGame(diffB, diffA, layout, first);

    const aPts = aIsRed ? sc.total.red : sc.total.black;
    const bPts = aIsRed ? sc.total.black : sc.total.red;
    marginSum += aPts - bPts;

    if (sc.winner === 'tie') ties++;
    else if ((sc.winner === G.RED) === aIsRed) wins++;
    else losses++;
  }

  return { wins, losses, ties, games, ms: Date.now() - t0,
           margin: marginSum / games };
}

// Wilson lower bound — with 30 games a raw 60% win rate is not evidence of
// anything, and this makes that obvious instead of letting noise look like
// a result. Counts ties as half a win.
function confidence(w, t, n) {
  if (!n) return 0;
  const p = (w + t / 2) / n, z = 1.96;
  const d = 1 + z * z / n;
  const c = p + z * z / (2 * n);
  const m = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n));
  return (c - m) / d;
}

function report(label, r) {
  const rate = ((r.wins + r.ties / 2) / r.games * 100).toFixed(1);
  const lo = (confidence(r.wins, r.ties, r.games) * 100).toFixed(1);
  console.log(
    `${label.padEnd(12)} ${String(r.wins).padStart(3)}W ` +
    `${String(r.losses).padStart(3)}L ${String(r.ties).padStart(3)}T  ` +
    `score ${rate.padStart(5)}%  (95% lower bound ${lo}%)  ` +
    `avg margin ${r.margin >= 0 ? '+' : ''}${r.margin.toFixed(1)}  ` +
    `${(r.ms / 1000).toFixed(1)}s`
  );
}

// --- per-move timing -----------------------------------------------------
// The browser runs this on an iPhone, so worst-case move time matters more
// than the average. Reports the slowest single move seen, not just the mean.
function speedTest(games = 12) {
  console.log('\nper-move timing (worst case matters — phones are slower)\n');
  for (const d of [1, 2, 3, 4, 5]) {
    const times = [];
    for (let i = 0; i < games; i++) {
      const layout = layouts[Math.floor(Math.random() * layouts.length)];
      let s = G.createState(layout, G.RED);
      while (!s.over) {
        const t0 = process.hrtime.bigint();
        const m = B.chooseMove(s, LEVEL, d);
        times.push(Number(process.hrtime.bigint() - t0) / 1e6);
        if (!m) break;
        s = G.applyMove(s, m.r, m.c);
      }
    }
    times.sort((a, b) => a - b);
    const mean = times.reduce((a, x) => a + x, 0) / times.length;
    const p95 = times[Math.floor(times.length * 0.95)];
    console.log(`  difficulty ${d}:  mean ${mean.toFixed(1)}ms   ` +
                `p95 ${p95.toFixed(1)}ms   max ${times.at(-1).toFixed(1)}ms`);
  }
}

// --- entry ---------------------------------------------------------------

const args = process.argv.slice(2);

if (args[0] === '--speed') {
  speedTest(+args[1] || 12);
} else if (args.length >= 2) {
  const [a, b, n = 100] = args.map(Number);
  console.log(`\ndifficulty ${a} vs difficulty ${b}, ${n} games (from ${a}'s view)\n`);
  report(`${a} vs ${b}`, match(a, b, +n));
} else {
  // Each difficulty against the one below it — that's the property we
  // actually care about: does the ladder monotonically increase?
  const n = 40;
  console.log(`\nadjacent-rung ladder check, ${n} games each\n`);
  for (const [a, b] of [[2, 1], [3, 2], [4, 3], [5, 4]])
    report(`${a} vs ${b}`, match(a, b, n));

  console.log(`\nspread check (should be lopsided)\n`);
  report('5 vs 1', match(5, 1, n));
  report('5 vs 2', match(5, 2, n));
  report('3 vs 1', match(3, 1, n));
}
