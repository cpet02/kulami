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
let mode = null;          // 'solo' | 'bot' | 'net'
let state = null;
let myColour = null;      // in solo this is always the side to move
let seq = 0;
let level = 0;
let tentative = null;
let legalSet = new Set();
let layouts = null;       // only needed for solo play
let roomCode = null;
let botDifficulty = 3;    // 1-5, only meaningful in mode 'bot'
let botTimer = null;
let suppressAnim = false; // true during a bulk repaint (see syncMarble)

// Surviving a full page reload/tab close needs the room code to outlive
// the JS variable above — cid is already persistent (localStorage), so
// pairing it with a persisted room code lets a reload silently reattach
// to the same still-alive room instead of landing back at the menu.
const ROOM_KEY = 'kulami_room';
const saveRoom = code => localStorage.setItem(ROOM_KEY, code);
const clearRoom = () => localStorage.removeItem(ROOM_KEY);

const key = (r, c) => `${r},${c}`;
// In 'solo' both seats are the human's. In 'bot' only myColour is.
const myTurn = () => state && !state.over &&
  (mode === 'solo' || state.turn === myColour);

/* ================= networking ================= */

// Fill this in once the Worker is deployed, e.g. 'kulami.you.workers.dev'
// (or your custom domain route). Pages serves the static client from a
// different origin than the Worker, so this can't be same-origin anymore.
// Same-origin: a Worker Route on `playpanels.app/ws*` overlays the Pages
// custom domain, so the client and the Worker share a hostname and this
// needs no hardcoded host. Kept below purely as a one-line revert path.
const WORKER_HOST = 'kulami.christian-petricca02.workers.dev';
const WS_URL = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;

let heartbeatTimer = null;
let intentionalClose = false; // set right before a deliberate Quit/leave
let reconnectAttempts = 0;
let autoRejoining = false;    // true only for the page-load rejoin attempt
const MAX_RECONNECT_ATTEMPTS = 5;

function connect(onOpen) {
  // Detach and close any previous socket first. Left alone, its onclose
  // fires AFTER the new socket is assigned to `ws` and schedules a rejoin
  // against whatever roomCode is current — which is how a fresh Host ends
  // up rejoining a room that has no game yet.
  if (ws) {
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    try { ws.close(); } catch {}
  }
  clearInterval(heartbeatTimer);
  reconnectAttempts = 0;
  intentionalClose = false;

  ws = new WebSocket(WS_URL);
  const self = ws;
  ws.onopen = () => {
    if (ws !== self) return;   // superseded while connecting
    reconnectAttempts = 0;
    onOpen();
    clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => send({ type: 'ping' }), 20000);
  };
  ws.onmessage = e => onMessage(JSON.parse(e.data));
  ws.onclose = () => {
    if (ws !== self) return;   // an older socket closing; not our problem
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
      // A room that exists but hasn't been dealt yet. Should no longer
      // reach us (the server sends 'created' instead), but rendering a
      // null state paints an empty board over the lobby, so refuse it.
      if (!msg.state) {
        $('app').classList.add('hidden');
        $('lobby').classList.remove('hidden');
        show('waiting');
        break;
      }
      const fresh = state === null;
      state = msg.state;
      seq = msg.seq;
      level = msg.level;
      myColour = msg.yourColour;
      tentative = null;
      if (fresh || $('app').classList.contains('hidden') || layoutChanged()) startGameUI();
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

// boardType: 'rect' | 'nonrect' | 'custom'.
// boardChoice: -1 = random (within the active preloaded set), otherwise a
// 0-based index into that set's layouts array. Meaningless for 'custom'.
let boardType = 'rect';
let boardChoice = -1;
let nonrectLayouts = null;
let customLayout = null;   // {rows,cols,panels} built in the editor, or null

async function ensureLayouts() {
  if (!layouts) layouts = await fetch('layouts.json').then(r => r.json());
  return layouts;
}
async function ensureNonrectLayouts() {
  if (!nonrectLayouts) nonrectLayouts = await fetch('layouts-nonrect.json').then(r => r.json());
  return nonrectLayouts;
}
function activeLayoutSet() {
  return boardType === 'nonrect' ? nonrectLayouts : layouts;
}

async function renderPreview() {
  const pv = $('preview');

  if (boardType === 'custom') {
    if (!customLayout) {
      pv.className = 'rand';
      pv.style.gridTemplateColumns = '';
      pv.style.width = pv.style.height = '';
      pv.textContent = 'none yet';
      return;
    }
    return paintPreviewLayout(customLayout);
  }

  if (boardChoice < 0) {
    pv.className = 'rand';
    pv.style.gridTemplateColumns = '';
    pv.style.width = pv.style.height = '';
    pv.textContent = 'random';
    return;
  }
  const ls = boardType === 'nonrect' ? await ensureNonrectLayouts() : await ensureLayouts();
  paintPreviewLayout(ls[boardChoice]);
}

function paintPreviewLayout(layout) {
  const pv = $('preview');
  const st = G.createState(layout, G.RED);   // cheap: only used for panel ids
  pv.className = '';
  pv.textContent = '';
  // Non-rectangular boards can have rows !== cols (the bounding box of an
  // irregular shape isn't guaranteed square) — fit the container to that
  // ratio within a fixed 108x108 box (like object-fit:contain) so cells
  // stay square instead of getting stretched or clipped.
  const MAX = 108;
  const w = st.cols >= st.rows ? MAX : Math.round(MAX * st.cols / st.rows);
  const h = st.rows >= st.cols ? MAX : Math.round(MAX * st.rows / st.cols);
  pv.style.width = `${w}px`;
  pv.style.height = `${h}px`;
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

// ---- board type toggle: rectangle (preloaded) / irregular (preloaded) /
// custom (built in the editor). Only one is ever active — switching resets
// boardChoice to random so a leftover index from one set doesn't silently
// carry into another set's (different-length, different-shape) array. ----

function setBoardType(type) {
  boardType = type;
  for (const btn of document.querySelectorAll('.typebtn'))
    btn.classList.toggle('active', btn.dataset.boardtype === type);
  $('boardNumRow').classList.toggle('hidden', type === 'custom');
  $('randomBtn').classList.toggle('hidden', type === 'custom');
  $('customRow').classList.toggle('hidden', type !== 'custom');
  boardChoice = -1;
  $('randomBtn').classList.add('active');
  if (type === 'nonrect') ensureNonrectLayouts().then(renderPreview);
  else if (type === 'rect') ensureLayouts().then(renderPreview);
  else renderPreview();
  updateCustomStatus();
}

function updateCustomStatus() {
  $('customStatus').textContent = customLayout ? 'Custom board ready.' : 'No custom board built yet.';
}

document.querySelectorAll('.typebtn').forEach(btn => {
  btn.onclick = () => setBoardType(btn.dataset.boardtype);
});

setBoardType('rect');

/* ================= custom board editor ================= */

$('editCustomBtn').onclick = () => {
  $('lobby').classList.add('hidden');
  $('editor').classList.remove('hidden');
  globalThis.KulamiEditor.init({
    onChange: ok => { $('edUse').disabled = !ok; },
  });
};
$('edBack').onclick = () => {
  $('editor').classList.add('hidden');
  $('lobby').classList.remove('hidden');
};
$('edClear').onclick = () => globalThis.KulamiEditor.reset();
$('edUse').onclick = () => {
  const layout = globalThis.KulamiEditor.toLayout();
  if (!layout || !globalThis.KulamiEditor.validate().ok) return;
  customLayout = layout;
  $('editor').classList.add('hidden');
  $('lobby').classList.remove('hidden');
  updateCustomStatus();
  renderPreview();
};

// ---- marble count: slider plus an explicit "back to default" button, so
// the standard 28-each game is always one tap away and it's obvious when
// you've deviated from it. Purely a strategy knob — scoring is untouched. ----

const DEFAULT_MARBLES = 28;
let marbleCount = DEFAULT_MARBLES;

function setMarbles(n, { isDefault = false } = {}) {
  marbleCount = Math.max(5, Math.min(40, Math.round(n) || DEFAULT_MARBLES));
  $('marbleRange').value = marbleCount;
  $('marbleVal').textContent = marbleCount;
  $('marbleDefBtn').classList.toggle('active',
    isDefault || marbleCount === DEFAULT_MARBLES);
}

$('marbleRange').addEventListener('input', () => setMarbles(+$('marbleRange').value));
$('marbleDefBtn').onclick = () => setMarbles(DEFAULT_MARBLES, { isDefault: true });
setMarbles(DEFAULT_MARBLES, { isDefault: true });

$('diffRange').addEventListener('input', () => {
  botDifficulty = +$('diffRange').value;
  $('diffVal').textContent = botDifficulty;
});

function gameOptions() {
  return {
    level: +$('levelSel').value,
    // -2 = a full custom layout rides along in customLayout below;
    // -1 = server/local picks at random from the active preloaded set.
    boardIndex: boardType === 'custom' ? -2 : boardChoice,
    boardType,                        // 'rect' | 'nonrect' | 'custom' — local-mode picks the right array
    customLayout: boardType === 'custom' ? customLayout : null,
    firstColour: $('firstSel').value, // 'random' | 'red' | 'black'
    marbles: marbleCount,             // host's choice governs in net play
  };
}

function show(which) {
  for (const id of ['lobbyMain', 'waiting', 'joining'])
    $(id).classList.toggle('hidden', id !== which);
  $('lobbyErr').textContent = '';
}
function showErr(m) { $('lobbyErr').textContent = m; }

function boardReady() {
  if (boardType === 'custom' && !customLayout) {
    showErr('Build a custom board first, or switch board type');
    return false;
  }
  return true;
}

$('hostBtn').onclick = () => {
  if (!boardReady()) return;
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

async function ensureActiveLayouts() {
  if (boardType === 'nonrect') await ensureNonrectLayouts();
  else if (boardType === 'rect') await ensureLayouts();
}

$('soloBtn').onclick = async () => {
  if (!boardReady()) return;
  mode = 'solo';
  await ensureActiveLayouts();
  newSoloGame();
};

$('botBtn').onclick = async () => {
  if (!boardReady()) return;
  mode = 'bot';
  botDifficulty = +$('diffRange').value;
  await ensureActiveLayouts();
  newSoloGame();
};

// Covers both local modes. In 'bot' the human is always Red and the CPU is
// Black — the "First move" setting still decides who actually starts, so
// picking Black there is how you play second.
function newSoloGame() {
  const o = gameOptions();
  level = o.level;
  const set = o.boardType === 'nonrect' ? nonrectLayouts : layouts;
  const layout = o.boardType === 'custom'
    ? o.customLayout
    : o.boardIndex >= 0 ? set[o.boardIndex] : set[Math.floor(Math.random() * set.length)];
  const first = o.firstColour === 'random'
    ? (Math.random() < 0.5 ? G.RED : G.BLACK)
    : o.firstColour;
  state = G.createState(layout, first, o.marbles);
  myColour = mode === 'bot' ? G.RED : null;
  tentative = null;
  clearTimeout(botTimer);
  startGameUI();
  maybeBotMove();
}

/* ================= bot ================= */

// The search is synchronous and can take ~100ms at difficulty 5, so it runs
// on a timeout: that lets the "Thinking…" label paint first, and gives a
// short beat so the CPU's reply doesn't appear instantly on top of yours.
function maybeBotMove() {
  if (mode !== 'bot' || !state || state.over) return;
  if (state.turn === myColour) return;
  clearTimeout(botTimer);
  $('subLabel').textContent = 'Thinking…';
  $('subLabel').classList.add('thinking');
  botTimer = setTimeout(() => {
    if (mode !== 'bot' || !state || state.over || state.turn === myColour) return;
    const move = globalThis.KulamiBot.chooseMove(state, level, botDifficulty);
    $('subLabel').classList.remove('thinking');
    if (!move) return;
    state = G.applyMove(state, move.r, move.c);
    refresh();
  }, 380);
}

function backToMenu() {
  if (mode === 'net') { intentionalClose = true; send({ type: 'leave' }); }
  if (ws) { ws.close(); ws = null; }
  clearTimeout(botTimer);
  $('subLabel').classList.remove('thinking');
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

/* ================= rules modal ================= */

const openRules  = () => $('rules').classList.remove('hidden');
const closeRules = () => $('rules').classList.add('hidden');

$('rulesBtn').onclick = openRules;
$('rulesBtnGame').onclick = openRules;
$('rulesClose').onclick = closeRules;
// Backdrop click closes; clicks inside the card must not, hence the target
// check against the overlay itself rather than any descendant.
$('rules').addEventListener('click', e => { if (e.target === $('rules')) closeRules(); });
document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && !$('rules').classList.contains('hidden')) closeRules();
});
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
  if (mode === 'solo' || mode === 'bot') newSoloGame();
  else send({ type: 'rematch' });
};

/* ================= board ================= */

function startGameUI() {
  $('lobby').classList.add('hidden');
  $('app').classList.remove('hidden');
  $('overlay').classList.add('hidden');
  $('showResultsBtn').classList.add('hidden');
  buildBoard();
  // A fresh board / rejoin / rematch repaints many cells at once; animating
  // all of them is exactly the noise we're avoiding.
  suppressAnim = true;
  refresh();
  suppressAnim = false;
}

// Signature of the board's shape. A rematch can deal a different layout
// (random board), and refresh() alone would then paint the new state onto
// the old grid — so compare and rebuild when the shape actually changes.
let builtSig = null;
function boardSig(st) {
  return st ? `${st.rows}x${st.cols}:` +
    st.cells.map(c => (c ? c.panelId : 'v')).join(',') : '';
}
function layoutChanged() { return boardSig(state) !== builtSig; }

function buildBoard() {
  builtSig = boardSig(state);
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
  // Queued via requestAnimationFrame and the resize/orientation listeners,
  // so it can land after backToMenu() has nulled the state.
  if (!state) return;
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

// ---- advanced-rule highlighting (Level 1 area / Level 2 chains) ----
// Toggleable per colour per kind, so players choose how much is on screen
// at once, and can see red's and black's numbers separately since the
// DIFFERENCE between them is what actually scores.
const hlState = { 'area-red': false, 'area-black': false, 'chain-red': false, 'chain-black': false };

document.querySelectorAll('.hltoggle').forEach(btn => {
  btn.onclick = () => {
    const k = btn.dataset.hl;
    hlState[k] = !hlState[k];
    btn.classList.toggle('on', hlState[k]);
    paintHighlights();
  };
});

// Perspective-aware highlight button labels: "Your area"/"Opponent's area"
// when there's a fixed identity (bot/net play), or plain colour names in
// solo pass-and-play where both seats are "you". Clarifies team membership
// without needing to memorise which literal colour you're playing.
function updateHlLabels() {
  const perspective = (mode === 'bot' || mode === 'net') && myColour;
  const nameFor = (colour, kind) => {
    if (perspective) return colour === myColour ? `Your ${kind}` : `Opponent's ${kind}`;
    return `${colour === G.RED ? 'Red' : 'Black'} ${kind}`;
  };
  const set = (hl, text) => {
    const btn = document.querySelector(`.hltoggle[data-hl="${hl}"]`);
    if (btn) btn.textContent = text;
  };
  set('area-red', nameFor(G.RED, 'area'));
  set('area-black', nameFor(G.BLACK, 'area'));
  set('chain-red', nameFor(G.RED, 'chains'));
  set('chain-black', nameFor(G.BLACK, 'chains'));
}

function paintHighlights() {
  const board = $('board');
  for (const el of board.children) el.classList.remove(
    'hl-area-red', 'hl-area-black', 'hl-chain-red', 'hl-chain-black');
  if (!state) return;

  const anyOn = Object.values(hlState).some(Boolean);
  if (!anyOn) return;

  const paint = (cells, cls) => {
    for (const { r, c } of cells) {
      const el = board.children[r * state.cols + c];
      if (el) el.classList.add(cls);
    }
  };

  if (hlState['area-red']) paint(G.largestArea(state, G.RED), 'hl-area-red');
  if (hlState['area-black']) paint(G.largestArea(state, G.BLACK), 'hl-area-black');
  if (hlState['chain-red']) for (const run of G.chains(state, G.RED)) paint(run, 'hl-chain-red');
  if (hlState['chain-black']) for (const run of G.chains(state, G.BLACK)) paint(run, 'hl-chain-black');
}

// "You are Red / Opponent is Black" — redundant with the coloured dots,
// but an explicit label removes any doubt in bot/net play. Also surfaces
// CPU strength right on Black's box in bot mode (Black is always the CPU
// there — see maybeBotMove), as a standing reminder of what you're playing
// against without having to reopen the lobby.
function updateIdentityTags() {
  const perspective = (mode === 'bot' || mode === 'net') && myColour;
  const tagFor = colour => {
    if (!perspective) return '';
    return colour === myColour ? 'You' : 'Opponent';
  };
  $('whoTagRed').textContent = tagFor(G.RED);
  $('whoTagBlack').textContent = tagFor(G.BLACK);

  const showCpu = mode === 'bot';
  $('cpuBadgeBlack').classList.toggle('hidden', !showCpu);
  if (showCpu) $('cpuBadgeBlack').textContent = `CPU Lv ${botDifficulty}`;
  $('cpuBadgeRed').classList.add('hidden');
}

function refresh() {
  legalSet = new Set(G.legalMoves(state).map(m => key(m.r, m.c)));
  const mine = myTurn();
  $('board').classList.toggle('notmine', !mine);

  // The toggle bar itself only makes sense once an advanced rule is in
  // play. Levels aren't cumulative past that: area toggles apply to 1/2,
  // chain toggles apply to 2/3 — mirrors the wantArea/wantChains split in
  // game.js's score().
  const hasArea = level === 1 || level === 2;
  const hasChains = level === 2 || level === 3;
  $('hlBar').classList.toggle('hidden', !hasArea && !hasChains);
  for (const btn of document.querySelectorAll('.hltoggle[data-hl^="area-"]'))
    btn.classList.toggle('hidden', !hasArea);
  for (const btn of document.querySelectorAll('.hltoggle[data-hl^="chain-"]'))
    btn.classList.toggle('hidden', !hasChains);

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

    el.classList.remove('prev-red', 'prev-black');
    const blockedColour = cell && blockedByPanel.get(cell.panelId);
    if (blockedColour === G.RED) el.classList.add('prev-red');
    else if (blockedColour === G.BLACK) el.classList.add('prev-black');

    if (cell.marble) {
      syncMarble(hole, cell.marble, false);
      el.classList.remove('legal');
    } else if (tentative && tentative.r === r && tentative.c === c) {
      syncMarble(hole, state.turn, true);
      el.classList.remove('legal');
    } else {
      syncMarble(hole, null, false);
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

  paintHighlights();
  updateHlLabels();
  updateIdentityTags();
  if (state.over) showResult();
}

function marbleEl(colour, ghost) {
  const m = document.createElement('div');
  m.className = `marble ${colour}${ghost ? ' ghost' : ''}`;
  m.dataset.colour = colour;
  return m;
}

// Reconciles ONE hole to the marble it should be showing, reusing the
// existing node whenever possible. This is what stops the whole board from
// re-popping on every tap: refresh() used to wipe each hole and rebuild
// every marble, so the CSS drop animation (then on .marble itself) fired
// board-wide on any action. Now .drop is added only to a node that is
// genuinely appearing, and a ghost being confirmed just loses its .ghost
// class rather than being replaced — so the marble animates once, on
// placement, and never again.
function syncMarble(hole, colour, ghost) {
  const existing = hole.firstChild;

  if (!colour) { if (existing) existing.remove(); return; }

  if (existing && existing.dataset.colour === colour) {
    existing.classList.toggle('ghost', !!ghost);
    return;
  }

  if (existing) existing.remove();
  const m = marbleEl(colour, ghost);
  if (!suppressAnim) {
    m.classList.add('drop');
    m.addEventListener('animationend', () => m.classList.remove('drop'), { once: true });
  }
  hole.appendChild(m);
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
  if (mode === 'solo' || mode === 'bot') {
    state = G.applyMove(state, tentative.r, tentative.c);
    tentative = null;
    refresh();
    maybeBotMove();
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

// Mini board for the results card: every panel filled with whoever took the
// majority of it, grey where it's unclaimed (tied or empty). score() already
// hands back an owners map (panelId -> 'red' | 'black' | null), so this is
// pure presentation — no extra rules logic. Reuses edgeClasses() so panel
// shapes read the same as the real board and the lobby preview.
function renderBoxBoard(owners) {
  const wrap = document.createElement('div');
  wrap.className = 'miniboard';
  wrap.style.gridTemplateColumns = `repeat(${state.cols}, 1fr)`;
  wrap.style.gridTemplateRows = `repeat(${state.rows}, 1fr)`;

  for (let r = 0; r < state.rows; r++) {
    for (let c = 0; c < state.cols; c++) {
      const cell = state.cells[r * state.cols + c];
      const d = document.createElement('div');
      if (!cell) {
        d.className = 'mcell void';
      } else {
        const own = owners[cell.panelId];
        const cls = own === G.RED ? 'own-red' : own === G.BLACK ? 'own-black' : 'own-none';
        d.className = 'mcell ' + cls + ' ' +
          edgeClasses(state.cells, state.rows, state.cols, r, c).join(' ');
      }
      wrap.appendChild(d);
    }
  }
  return wrap;
}

function panelTally(owners) {
  const t = { red: 0, black: 0, none: 0 };
  for (const p of Object.values(state.panels)) {
    const own = owners[p.id];
    if (own === G.RED) t.red++; else if (own === G.BLACK) t.black++; else t.none++;
  }
  return t;
}

function showResult() {
  const s = G.score(state, level);
  // Single final line — the mini board above already shows HOW the score was
  // built, so the per-category breakdown (panels / area / chains) was just
  // repeating it in numbers.
  let html = `<div class="finalscore">` +
    `<span class="fs-red">Red ${s.total.red}</span>` +
    `<span class="fs-dash">—</span>` +
    `<span class="fs-black">${s.total.black} Black</span></div>`;

  let verdict;
  if (s.winner === 'tie') verdict = "It's a tie";
  else if (mode === 'net') verdict = s.winner === myColour ? 'You win!' : 'You lose';
  else verdict = s.winner === 'red' ? 'Red wins' : 'Black wins';
  html += `<div class="win">${verdict}</div>`;

  const t = panelTally(s.owners);
  html = `<div class="boxlegend">
      <span><i class="swatch r"></i>${t.red}</span>
      <span><i class="swatch b"></i>${t.black}</span>
      <span><i class="swatch n"></i>${t.none}</span>
    </div>` + html;

  $('ovBody').innerHTML = html;
  $('ovBody').prepend(renderBoxBoard(s.owners));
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
