const G = globalThis.KulamiRules;
const $ = id => document.getElementById(id);

// Persistent identity so a reload/reconnect resumes the same seat instead
// of looking like a brand-new player.
function getClientId() {
  let id = localStorage.getItem('kulami_cid');
  if (!id) {
    id = crypto.randomUUID();
    localStorage.setItem('kulami_cid', id);
  }
  return id;
}
const clientId = getClientId();

function rememberActiveRoom(code) {
  localStorage.setItem('kulami_room', JSON.stringify({ code }));
}
function forgetActiveRoom() {
  localStorage.removeItem('kulami_room');
}
function getActiveRoom() {
  try { return JSON.parse(localStorage.getItem('kulami_room')); }
  catch { return null; }
}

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
let oppConnected = true;

const key = (r, c) => `${r},${c}`;
const myTurn = () => state && !state.over && (mode === 'solo' || state.turn === myColour);

/* ================= networking ================= */

// Fill this in once the Worker is deployed, e.g. 'kulami.you.workers.dev'
// (or your custom domain route). Pages serves the static client from a
// different origin than the Worker, so this can't be same-origin anymore.
const WORKER_HOST = 'kulami.christian-petricca02.workers.dev';

let heartbeatTimer = null;

function connect(onOpen) {
  ws = new WebSocket(`wss://${WORKER_HOST}/ws`);
  console.log('WS OPENING');
  ws.onopen = () => {
    console.log('WS OPEN');
    onOpen();
    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => send({ type: 'ping' }), 20000);
  };
  ws.onmessage = e => onMessage(JSON.parse(e.data));
  ws.onclose = (ev) => {
    console.log('WS CLOSED', 'code:', ev.code, 'reason:', ev.reason, 'wasClean:', ev.wasClean);
    clearInterval(heartbeatTimer);
    if (mode === 'net') toast('Disconnected');
  };
  ws.onerror = (ev) => { console.log('WS ERROR', ev); showErr('Connection failed'); };
}

function send(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    console.log('OUT', msg.type, msg);
    ws.send(JSON.stringify({ ...msg, cid: clientId }));
  } else {
    console.log('SEND SKIPPED (socket not open)', msg.type, ws && ws.readyState);
  }
}

function onMessage(msg) {
  console.log('IN', msg.type, msg);
  switch (msg.type) {
    case 'created':
      roomCode = msg.code;
      rememberActiveRoom(roomCode);
      $('codeDisplay').textContent = msg.code;
      show('waiting');
      break;

    case 'state': {
      const fresh = state === null;
      const wasConnected = oppConnected;
      state = msg.state;
      seq = msg.seq;
      level = msg.level;
      myColour = msg.yourColour;
      oppConnected = msg.opponentConnected;
      tentative = null;
      if (fresh || $('app').classList.contains('hidden')) startGameUI();
      else refresh();
      if (!fresh && !wasConnected && oppConnected) toast('Opponent reconnected');
      break;
    }

    case 'opponentDisconnected':
      oppConnected = false;
      toast('Opponent disconnected — waiting for them to reconnect');
      break;

    case 'opponentLeft':
      forgetActiveRoom();
      showOpponentLeftBanner();
      break;

    case 'error':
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

let boardChoice = -1;   // -1 = random, otherwise index into layouts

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

async function stepBoard(delta) {
  const ls = await ensureLayouts();
  // index -1 is "random", then 0..n-1; wrap around the whole range
  boardChoice = ((boardChoice + 1 + delta) + (ls.length + 1)) % (ls.length + 1) - 1;
  $('boardLabel').textContent = boardChoice < 0 ? 'Random' : `${boardChoice + 1} / ${ls.length}`;
  renderPreview();
}

$('boardPrev').onclick = () => stepBoard(-1);
$('boardNext').onclick = () => stepBoard(1);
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
  connect(() => send({ type: 'create', ...gameOptions() }));
};
$('joinBtn').onclick = () => { show('joining'); $('codeInput').focus(); };
$('joinBack').onclick = () => { show('lobbyMain'); };
$('waitBack').onclick = () => { if (mode === 'net') { send({ type: 'leave' }); forgetActiveRoom(); } if (ws) ws.close(); mode = null; show('lobbyMain'); };
$('joinGo').onclick = () => {
  const code = $('codeInput').value.trim().toUpperCase();
  if (code.length !== 4) return showErr('Codes are 4 letters');
  mode = 'net';
  roomCode = code;
  rememberActiveRoom(code);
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
  console.log('backToMenu() called, mode=', mode);
  clearOpponentLeftBanner();
  if (mode === 'net') { send({ type: 'leave' }); forgetActiveRoom(); }
  if (ws) { console.log('closing ws'); ws.close(); ws = null; }
  mode = null; state = null; tentative = null;
  $('overlay').classList.add('hidden');
  $('app').classList.add('hidden');
  $('lobby').classList.remove('hidden');
  show('lobbyMain');
}
$('quitBtn').onclick = backToMenu;
$('ovClose').onclick = backToMenu;
$('ovAgain').onclick = () => {
  $('overlay').classList.add('hidden');
  if (mode === 'solo') newSoloGame();
  else send({ type: 'rematch' });
};

// On load, if we have a remembered room, try to resume it silently.
(function tryAutoRejoin() {
  const active = getActiveRoom();
  if (!active) return;
  mode = 'net';
  roomCode = active.code;
  connect(() => send({ type: 'rejoin', code: active.code }));
})();

/* ================= board ================= */

function startGameUI() {
  $('lobby').classList.add('hidden');
  $('app').classList.remove('hidden');
  $('overlay').classList.add('hidden');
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
}

function refresh() {
  legalSet = new Set(G.legalMoves(state).map(m => key(m.r, m.c)));
  const last = G.lastMove(state);
  const mine = myTurn();
  $('board').classList.toggle('notmine', !mine);

  for (const el of $('board').children) {
    const r = +el.dataset.r, c = +el.dataset.c;
    const cell = state.cells[r * state.cols + c];
    if (!cell) continue;

    const hole = el.firstChild;
    hole.innerHTML = '';
    el.classList.toggle('lastmove', !!last && last.r === r && last.c === c);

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

let oppLeftTimer = null;
let oppLeftEl = null;

function showOpponentLeftBanner() {
  clearOpponentLeftBanner(); // in case one is already showing somehow

  let secondsLeft = 60;

  oppLeftEl = document.createElement('div');
  oppLeftEl.style.cssText = `
    position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%);
    background: #222; color: #fff; padding: 12px 16px; border-radius: 10px;
    display: flex; align-items: center; gap: 12px; z-index: 9999;
    font: 14px system-ui, sans-serif; box-shadow: 0 4px 16px rgba(0,0,0,.4);
  `;

  const label = document.createElement('span');
  const btn = document.createElement('button');
  btn.textContent = 'Leave now';
  btn.style.cssText = `
    background: #ffd75e; color: #222; border: none; border-radius: 6px;
    padding: 6px 12px; font: inherit; font-weight: 600; cursor: pointer;
  `;
  btn.onclick = () => { clearOpponentLeftBanner(); backToMenu(); };

  oppLeftEl.appendChild(label);
  oppLeftEl.appendChild(btn);
  document.body.appendChild(oppLeftEl);

  const render = () => {
    label.textContent = `Opponent left — game ends in ${secondsLeft}s`;
  };
  render();

  oppLeftTimer = setInterval(() => {
    secondsLeft--;
    if (secondsLeft <= 0) {
      clearOpponentLeftBanner();
      backToMenu();
      return;
    }
    render();
  }, 1000);
}

function clearOpponentLeftBanner() {
  if (oppLeftTimer) { clearInterval(oppLeftTimer); oppLeftTimer = null; }
  if (oppLeftEl) { oppLeftEl.remove(); oppLeftEl = null; }
}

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
