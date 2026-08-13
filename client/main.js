const G = globalThis.KulamiRules;
const $ = id => document.getElementById(id);

// Persistent identity so a reconnect resumes the same seat instead of
// looking like a brand-new player.
function getClientId() {
  let id = localStorage.getItem('kulami_cid');
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem('kulami_cid', id);
  }
  return id;
}
const clientId = getClientId();

let ws = null;
let mode = null;          // 'solo' | 'net'
let state = null;
let myColour = null;      // in solo this is always the side to move
let seq = 0;
let level = 0;
let tentative = null;
let legalSet = new Set();
let layouts = null;       // only needed for solo play
let roomCode = null;

// Surviving a full page reload/tab close needs the room code to outlive
// the JS variable above — cid is already persistent (localStorage), so
// pairing it with a persisted room code lets a reload silently reattach
// to the same still-alive room instead of landing back at the menu.
const ROOM_KEY = 'kulami_room';
const saveRoom = code => localStorage.setItem(ROOM_KEY, code);
const clearRoom = () => localStorage.removeItem(ROOM_KEY);

const key = (r, c) => `${r},${c}`;
const myTurn = () => state && !state.over && (mode === 'solo' || state.turn === myColour);

/* ================= networking ================= */

// Fill this in once the Worker is deployed, e.g. 'kulami.you.workers.dev'
// (or your custom domain route). Pages serves the static client from a
// different origin than the Worker, so this can't be same-origin anymore.
const WORKER_HOST = 'kulami.christian-petricca02.workers.dev';

let heartbeatTimer = null;
let intentionalClose = false; // set right before a deliberate Quit/leave
let reconnectAttempts = 0;
let autoRejoining = false;    // true only for the page-load rejoin attempt
const MAX_RECONNECT_ATTEMPTS = 5;

function connect(onOpen) {
  ws = new WebSocket(`wss://${WORKER_HOST}/ws`);
  ws.onopen = () => {
    reconnectAttempts = 0;
    onOpen();
    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => send({ type: 'ping' }), 20000);
  };
  ws.onmessage = e => onMessage(JSON.parse(e.data));
  ws.onclose = () => {
    clearInterval(heartbeatTimer);
    if (mode !== 'net') return;
    if (intentionalClose) return;
    // Dropped connection, not a deliberate Quit — the room keeps our seat,
    // so just try to reattach. No user-facing "reconnect" flow needed:
    // this is silent unless it fails outright.
    if (roomCode && reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
      reconnectAttempts++;
      toast('Reconnecting…');
      setTimeout(() => {
        if (mode === 'net' && !intentionalClose) {
          connect(() => send({ type: 'join', code: roomCode }));
        }
      }, Math.min(1000 * reconnectAttempts, 4000));
    } else if (roomCode) {
      toast('Connection lost');
    }
  };
  ws.onerror = () => showErr('Connection failed');
}

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ ...msg, cid: clientId }));
}

function onMessage(msg) {
  switch (msg.type) {
    case 'created':
      roomCode = msg.code;
      saveRoom(msg.code);
      $('codeDisplay').textContent = msg.code;
      show('waiting');
      break;

    case 'state': {
      autoRejoining = false;
      const fresh = state === null;
      state = msg.state;
      seq = msg.seq;
      level = msg.level;
      myColour = msg.yourColour;
      tentative = null;
      if (fresh || $('app').classList.contains('hidden')) startGameUI();
      else refresh();
      break;
    }

    case 'opponentLeft':
      toast('Opponent left');
      setTimeout(backToMenu, 1400);
      break;

    case 'error':
      // Auto-rejoin on load found nothing (room expired/both left) —
      // don't strand the user on an error screen, just drop them at menu.
      if (autoRejoining) { autoRejoining = false; clearRoom(); backToMenu(); break; }
      // a rejected move means our view was stale; server will resend state
      if ($('app').classList.contains('hidden')) showErr(msg.message);
      else toast(msg.message);
      break;
  }
}

/* ---------- shared: which sides of a cell are panel boundaries ---------- */

function edgeClasses(cells, rows, cols, r, c) {
  const cell = cells[r * cols + c];
  if (!cell) return [];
  const p = cell.panelId;
  const nb = (dr, dc) => {
    const nr = r + dr, nc = c + dc;
    if (nr < 0 || nc < 0 || nr >= rows || nc >= cols) return null;
    return cells[nr * cols + nc];
  };
  const out = [];
  if ((nb(-1, 0)?.panelId ?? -1) !== p) out.push('eT');
  if ((nb(1, 0)?.panelId ?? -1) !== p) out.push('eB');
  if ((nb(0, -1)?.panelId ?? -1) !== p) out.push('eL');
  if ((nb(0, 1)?.panelId ?? -1) !== p) out.push('eR');
  return out;
}

/* ================= lobby ================= */

let boardChoice = -1;   // -1 = random, otherwise index into layouts (0-based)

async function ensureLayouts() {
  if (!layouts) layouts = await fetch('layouts.json').then(r => r.json());
  return layouts;
}

async function renderPreview() {
  const pv = $('preview');
  if (boardChoice < 0) {
    pv.className = 'rand';
    pv.style.gridTemplateColumns = '';
    pv.textContent = 'random';
    return;
  }
  const ls = await ensureLayouts();
  const layout = ls[boardChoice];
  const st = G.createState(layout, G.RED);   // cheap: only used for panel ids
  pv.className = '';
  pv.textContent = '';
  pv.style.gridTemplateColumns = `repeat(${st.cols}, 1fr)`;
  pv.style.gridTemplateRows = `repeat(${st.rows}, 1fr)`;
  for (let r = 0; r < st.rows; r++)
    for (let c = 0; c < st.cols; c++) {
      const d = document.createElement('div');
      const cell = st.cells[r * st.cols + c];
      d.className = 'pcell ' + (cell ? edgeClasses(st.cells, st.rows, st.cols, r, c).join(' ') : 'void');
      pv.appendChild(d);
    }
}

// ---- board selector: number field (1-250) + steppers, Random as its own
// separate button so it isn't buried at one end of a long range. ----

function setBoardNum(n, { fromRandom = false } = {}) {
  n = Math.max(1, Math.min(250, Math.round(n) || 1));
  boardChoice = n - 1;
  $('boardNum').value = n;
  $('randomBtn').classList.remove('active');
  renderPreview();
}

function setRandom() {
  boardChoice = -1;
  $('randomBtn').classList.add('active');
  renderPreview();
}

$('boardNum').addEventListener('change', () => setBoardNum(+$('boardNum').value));
$('boardNum').addEventListener('input', () => { $('randomBtn').classList.remove('active'); });
$('boardDown').onclick = () => setBoardNum((boardChoice < 0 ? 1 : boardChoice + 1) - 1);
$('boardUp').onclick = () => setBoardNum((boardChoice < 0 ? 1 : boardChoice + 1) + 1);
$('randomBtn').onclick = setRandom;
renderPreview();

function gameOptions() {
  return {
    level: +$('levelSel').value,
    boardIndex: boardChoice,          // -1 = server picks at random
    firstColour: $('firstSel').value, // 'random' | 'red' | 'black'
  };
}

function show(which) {
  for (const id of ['lobbyMain', 'waiting', 'joining'])
    $(id).classList.toggle('hidden', id !== which);
  $('lobbyErr').textContent = '';
}
function showErr(m) { $('lobbyErr').textContent = m; }

$('hostBtn').onclick = () => {
  mode = 'net';
  intentionalClose = false;
  connect(() => send({ type: 'create', ...gameOptions() }));
};
$('joinBtn').onclick = () => { show('joining'); $('codeInput').focus(); };
$('joinBack').onclick = () => { show('lobbyMain'); };
$('waitBack').onclick = () => {
  if (mode === 'net') { intentionalClose = true; send({ type: 'leave' }); }
  if (ws) ws.close();
  mode = null; clearRoom(); show('lobbyMain');
};
$('joinGo').onclick = () => {
  const code = $('codeInput').value.trim().toUpperCase();
  if (code.length !== 4) return showErr('Codes are 4 letters');
  mode = 'net';
  intentionalClose = false;
  roomCode = code;
  saveRoom(code);
  connect(() => send({ type: 'join', code }));
};
$('codeInput').addEventListener('keydown', e => { if (e.key === 'Enter') $('joinGo').click(); });

$('soloBtn').onclick = async () => {
  mode = 'solo';
  await ensureLayouts();
  newSoloGame();
};

function newSoloGame() {
  const o = gameOptions();
  level = o.level;
  const layout = o.boardIndex >= 0
    ? layouts[o.boardIndex]
    : layouts[Math.floor(Math.random() * layouts.length)];
  const first = o.firstColour === 'random'
    ? (Math.random() < 0.5 ? G.RED : G.BLACK)
    : o.firstColour;
  state = G.createState(layout, first);
  tentative = null;
  startGameUI();
}

function backToMenu() {
  if (mode === 'net') { intentionalClose = true; send({ type: 'leave' }); }
  if (ws) { ws.close(); ws = null; }
  mode = null; state = null; tentative = null; roomCode = null;
  clearRoom();
  $('overlay').classList.add('hidden');
  $('showResultsBtn').classList.add('hidden');
  $('app').classList.add('hidden');
  $('lobby').classList.remove('hidden');
  show('lobbyMain');
}
$('quitBtn').onclick = backToMenu;
$('ovClose').onclick = backToMenu;
$('ovView').onclick = () => {
  $('overlay').classList.add('hidden');
  $('showResultsBtn').classList.remove('hidden');
};
$('showResultsBtn').onclick = () => {
  $('overlay').classList.remove('hidden');
  $('showResultsBtn').classList.add('hidden');
};
$('ovAgain').onclick = () => {
  $('overlay').classList.add('hidden');
  if (mode === 'solo') newSoloGame();
  else send({ type: 'rematch' });
};

/* ================= board ================= */

function startGameUI() {
  $('lobby').classList.add('hidden');
  $('app').classList.remove('hidden');
  $('overlay').classList.add('hidden');
  $('showResultsBtn').classList.add('hidden');
  buildBoard();
  refresh();
}

function buildBoard() {
  const b = $('board');
  b.innerHTML = '';
  b.style.gridTemplateColumns = `repeat(${state.cols}, 1fr)`;
  b.style.gridTemplateRows = `repeat(${state.rows}, 1fr)`;

  for (let r = 0; r < state.rows; r++) {
    for (let c = 0; c < state.cols; c++) {
      const cell = state.cells[r * state.cols + c];
      const el = document.createElement('div');
      el.className = 'cell';
      el.dataset.r = r; el.dataset.c = c;

      if (!cell) {
        el.classList.add('void');
      } else {
        for (const cls of edgeClasses(state.cells, state.rows, state.cols, r, c))
          el.classList.add(cls);

        const hole = document.createElement('div');
        hole.className = 'hole';
        el.appendChild(hole);

        el.addEventListener('click', () => onTap(r, c));
      }
      b.appendChild(el);
    }
  }

  // CSS alone (%-width + aspect-ratio, or %-inset for the ring) doesn't
  // reliably stay circular: the .eT/.eB/.eL/.eR margins make an individual
  // cell's own box non-square even though the grid tracks are square, so
  // any sizing derived from one cell's rect comes out oval — worse on
  // panel-edge cells (which is why narrow 1-wide panels looked smaller).
  // Instead, derive ONE diameter from the whole board's rect and apply it
  // uniformly to every hole/marble/ring.
  requestAnimationFrame(sizeHoles);
}

function sizeHoles() {
  const board = $('board');
  const rect = board.getBoundingClientRect();
  const cellW = rect.width / state.cols;
  const cellH = rect.height / state.rows;
  const d = Math.round(Math.min(cellW, cellH) * 0.72);

  for (const el of board.children) {
    if (el.classList.contains('void')) continue;
    const hole = el.children[0];
    if (hole) { hole.style.width = d + 'px'; hole.style.height = d + 'px'; }
  }
}

let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(sizeHoles, 100);
});
window.addEventListener('orientationchange', () => setTimeout(sizeHoles, 150));

function refresh() {
  legalSet = new Set(G.legalMoves(state).map(m => key(m.r, m.c)));
  const mine = myTurn();
  $('board').classList.toggle('notmine', !mine);

  // Blocked-panel markers: the last two moves' panels are exactly what's
  // off-limits next turn (mirrors blockedPanels() in game.js), coloured by
  // whoever played there.
  const blockedByPanel = new Map(); // panelId -> colour
  for (const h of state.history.slice(-2)) blockedByPanel.set(h.panelId, h.colour);

  for (const el of $('board').children) {
    const r = +el.dataset.r, c = +el.dataset.c;
    const cell = state.cells[r * state.cols + c];
    if (!cell) continue;

    const hole = el.children[0];
    hole.innerHTML = '';

    el.classList.remove('prev-red', 'prev-black');
    const blockedColour = cell && blockedByPanel.get(cell.panelId);
    if (blockedColour === G.RED) el.classList.add('prev-red');
    else if (blockedColour === G.BLACK) el.classList.add('prev-black');

    if (cell.marble) {
      hole.appendChild(marbleEl(cell.marble, false));
      el.classList.remove('legal');
    } else if (tentative && tentative.r === r && tentative.c === c) {
      hole.appendChild(marbleEl(state.turn, true));
      el.classList.remove('legal');
    } else {
      el.classList.toggle('legal', mine && !tentative && legalSet.has(key(r, c)));
    }
  }

  const s = G.score(state, level);
  $('ptsRed').textContent = s.total.red;
  $('ptsBlack').textContent = s.total.black;
  $('leftRed').textContent = state.marblesLeft.red;
  $('leftBlack').textContent = state.marblesLeft.black;
  $('scoreRed').classList.toggle('active', state.turn === G.RED);
  $('scoreBlack').classList.toggle('active', state.turn === G.BLACK);

  const last = G.lastMove(state);
  $('turnLabel').textContent =
    state.over ? 'Game over'
    : mode === 'net'
      ? (mine ? 'Your turn' : "Opponent's turn")
      : (state.turn === G.RED ? 'Red to play' : 'Black to play');

  $('subLabel').textContent =
    state.over ? ''
    : tentative ? 'Confirm your move'
    : !last ? (mine ? 'Place anywhere' : 'Waiting…')
    : `Row ${last.r + 1} or column ${last.c + 1} · ${legalSet.size} spots`;

  $('confirmBtn').disabled = !tentative;
  $('cancelBtn').disabled = !tentative;

  if (state.over) showResult();
}

function marbleEl(colour, ghost) {
  const m = document.createElement('div');
  m.className = `marble ${colour}${ghost ? ' ghost' : ''}`;
  return m;
}

/* ================= interaction ================= */

function onTap(r, c) {
  if (!myTurn()) return;
  if (tentative && tentative.r === r && tentative.c === c) { tentative = null; return refresh(); }
  if (!legalSet.has(key(r, c))) return;
  tentative = { r, c };
  refresh();
}

$('confirmBtn').onclick = () => {
  if (!tentative || !myTurn()) return;
  if (mode === 'solo') {
    state = G.applyMove(state, tentative.r, tentative.c);
    tentative = null;
    refresh();
  } else {
    // optimistic: apply locally, server broadcast is authoritative
    send({ type: 'move', r: tentative.r, c: tentative.c, seq });
    state = G.applyMove(state, tentative.r, tentative.c);
    tentative = null;
    refresh();
  }
};
$('cancelBtn').onclick = () => { tentative = null; refresh(); };

/* ================= misc ================= */

let toastTimer;
function toast(msg) {
  $('toast').textContent = msg;
  $('toast').classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.add('hidden'), 2000);
}

function showResult() {
  const s = G.score(state, level);
  const row = (l, a, b) => `<div class="row"><span>${l}</span><span>${a} — ${b}</span></div>`;
  let html = row('Panels', s.panels.red, s.panels.black);
  if (s.areas) html += row('Largest area', s.areas.red, s.areas.black);
  if (s.chains) html += row('Chains', s.chains.sums.red, s.chains.sums.black);
  html += `<div class="row tot"><span>Total</span><span>${s.total.red} — ${s.total.black}</span></div>`;

  let verdict;
  if (s.winner === 'tie') verdict = "It's a tie";
  else if (mode === 'net') verdict = s.winner === myColour ? 'You win!' : 'You lose';
  else verdict = s.winner === 'red' ? 'Red wins' : 'Black wins';
  html += `<div class="win">${verdict}</div>`;

  $('ovBody').innerHTML = html;
  $('overlay').classList.remove('hidden');
}

/* ================= reload/reattach ================= */

// Fires once on load. cid is already persistent; if we also have a saved
// room code, silently try to reattach to that room's seat before showing
// the menu. If the room's gone (both left, or it never existed), the
// 'error' handler above cleans up and falls back to the normal menu.
(function tryAutoRejoin() {
  const saved = localStorage.getItem(ROOM_KEY);
  if (!saved) return;
  mode = 'net';
  intentionalClose = false;
  autoRejoining = true;
  roomCode = saved;
  $('codeDisplay').textContent = saved;
  show('waiting');
  connect(() => send({ type: 'join', code: saved }));
})();
