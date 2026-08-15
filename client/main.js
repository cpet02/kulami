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

let boardChoice = -1;   // -1 = random, otherwise index into the active list (0-based)
let boardType = 'rectangular'; // 'rectangular' | 'nonRectangular' | 'custom'
let customBoard = null; // layout object once built

let layoutsRect = null, layoutsNonRect = null;

async function ensureLayouts() {
  if (!layoutsRect) layoutsRect = await fetch('layouts.json').then(r => r.json());
  if (!layoutsNonRect) layoutsNonRect = await fetch('nonrect_layouts.json').then(r => r.json());
  layouts = layoutsRect; // kept for anything that still reads the module-level `layouts`
  return { rect: layoutsRect, nonRect: layoutsNonRect };
}

function activeList() {
  return boardType === 'nonRectangular' ? layoutsNonRect : layoutsRect;
}

async function renderPreview() {
  const pv = $('preview');
  if (boardType === 'custom') {
    if (!customBoard) {
      pv.className = 'rand';
      pv.style.gridTemplateColumns = '';
      pv.textContent = 'no board built yet';
      return;
    }
    return renderPreviewLayout(customBoard);
  }
  if (boardChoice < 0) {
    pv.className = 'rand';
    pv.style.gridTemplateColumns = '';
    pv.textContent = 'random';
    return;
  }
  await ensureLayouts();
  const layout = activeList()[boardChoice];
  if (!layout) return;
  renderPreviewLayout(layout);
}

function renderPreviewLayout(layout) {
  const pv = $('preview');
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
  const max = activeList() ? activeList().length : 250;
  n = Math.max(1, Math.min(max, Math.round(n) || 1));
  boardChoice = n - 1;
  $('boardNum').max = max;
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

$('boardTypeSel').onchange = async () => {
  boardType = $('boardTypeSel').value;
  boardChoice = -1;
  $('randomBtn').classList.add('active');
  if (boardType === 'custom') {
    $('boardNavRow').classList.add('hidden');
    $('randomBtn').classList.add('hidden');
    $('buildCustomBtn').classList.add('hidden'); // opened automatically below, not via a second click
    if (customBoard) {
      $('customBoardStatus').classList.remove('hidden');
      $('customBoardStatus').textContent =
        `Custom board ready (${customBoard.rows}×${customBoard.cols}) — tap to rebuild`;
      $('buildCustomBtn').classList.remove('hidden');
      $('buildCustomBtn').textContent = 'Rebuild custom board';
    } else {
      $('customBoardStatus').classList.add('hidden');
      const { BoardBuilder } = await import('./boardBuilder.js');
      startBoardBuilder(BoardBuilder);
    }
  } else {
    $('boardNavRow').classList.remove('hidden');
    $('randomBtn').classList.remove('hidden');
    $('buildCustomBtn').classList.add('hidden');
    $('customBoardStatus').classList.add('hidden');
    await ensureLayouts();
    $('boardNum').max = activeList().length;
  }
  renderPreview();
};

renderPreview();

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

/* ================= board builder ================= */

let builder = null;
let selectedPieceIdx = null;
let selectedOrientFlipped = false;
let hoverOrigin = null;

$('buildCustomBtn').onclick = async () => {
  const { BoardBuilder } = await import('./boardBuilder.js');
  startBoardBuilder(BoardBuilder);
};

function startBoardBuilder(BoardBuilder) {
  builder = new BoardBuilder(8, 8);
  selectedPieceIdx = null;
  selectedOrientFlipped = false;
  hoverOrigin = null;
  $('boardBuilderModal').classList.remove('hidden');
  renderBuilderCanvas();
  updateBuilderUI();
}

function hoverPreviewCells() {
  if (selectedPieceIdx === null || !hoverOrigin) return new Set();
  const piece = builder.pieces[selectedPieceIdx];
  const [h, w] = selectedOrientFlipped ? [piece.w, piece.h] : [piece.h, piece.w];
  const { r, c } = hoverOrigin;
  if (!builder.canPlace(r, c, h, w)) return new Set();
  const out = new Set();
  for (let i = r; i < r + h; i++)
    for (let j = c; j < c + w; j++) out.add(`${i},${j}`);
  return out;
}

function renderBuilderCanvas() {
  const canvas = $('builderCanvas');
  canvas.innerHTML = '';
  canvas.style.gridTemplateColumns = `repeat(${builder.cols}, 1fr)`;
  canvas.style.gridTemplateRows = `repeat(${builder.rows}, 1fr)`;

  for (let r = 0; r < builder.rows; r++) {
    for (let c = 0; c < builder.cols; c++) {
      const cell = document.createElement('div');
      cell.className = 'builderCell';
      const panelId = builder.grid[r * builder.cols + c];
      cell.classList.add(panelId !== -1 ? 'occupied' : 'empty');
      cell.dataset.r = r; cell.dataset.c = c;

      cell.addEventListener('click', () => {
        if (builder.grid[r * builder.cols + c] !== -1) {
          builder.removePanelAt(r, c);
          renderBuilderCanvas();
          updateBuilderUI();
          return;
        }
        if (selectedPieceIdx === null) return;
        const piece = builder.pieces[selectedPieceIdx];
        if (piece.placed >= piece.count) return;
        const [h, w] = selectedOrientFlipped ? [piece.w, piece.h] : [piece.h, piece.w];
        if (builder.place(r, c, h, w, selectedPieceIdx)) {
          renderBuilderCanvas();
          updateBuilderUI();
        }
      });
      cell.addEventListener('mouseenter', () => {
        if (selectedPieceIdx === null || panelId !== -1) return;
        hoverOrigin = { r, c };
        for (const el of canvas.children) el.classList.remove('previewOk');
        for (const key of hoverPreviewCells()) {
          const [rr, cc] = key.split(',');
          const el = canvas.querySelector(`[data-r="${rr}"][data-c="${cc}"]`);
          if (el) el.classList.add('previewOk');
        }
      });

      canvas.appendChild(cell);
    }
  }
}

function renderPieceTray() {
  const tray = $('pieceTray');
  tray.innerHTML = '';
  builder.pieces.forEach((p, i) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pieceBtn' + (selectedPieceIdx === i ? ' selected' : '');
    btn.disabled = p.placed >= p.count;
    btn.textContent = `${p.w}×${p.h}  (${p.placed}/${p.count})`;
    btn.onclick = () => {
      selectedPieceIdx = selectedPieceIdx === i ? null : i;
      selectedOrientFlipped = false;
      hoverOrigin = null;
      renderPieceTray();
      renderBuilderCanvas();
    };
    tray.appendChild(btn);
  });

  const rotateBtn = document.createElement('button');
  rotateBtn.type = 'button';
  rotateBtn.className = 'ghost tiny rotateBtn';
  rotateBtn.textContent = '⟳';
  rotateBtn.title = 'Rotate';
  rotateBtn.disabled = selectedPieceIdx === null;
  rotateBtn.onclick = () => {
    selectedOrientFlipped = !selectedOrientFlipped;
    hoverOrigin = null;
    renderBuilderCanvas();
  };
  tray.appendChild(rotateBtn);
}

function updateBuilderUI() {
  const stats = builder.getStats();
  const isValid = builder.isValid();
  renderPieceTray();

  const status = $('builderStatus');
  if (isValid) {
    status.className = 'builderStatus valid';
    status.textContent = '✓ Board complete — all 17 panels, 64 cells.';
    $('playWithBoardBtn').disabled = false;
  } else {
    status.className = 'builderStatus invalid';
    status.textContent = `Panels: ${stats.panels}/17  •  Cells: ${stats.cells}/64  •  ${stats.remaining} remaining`;
    $('playWithBoardBtn').disabled = true;
  }
}

$('cancelBuilderBtn').onclick = () => {
  builder = null;
  $('boardBuilderModal').classList.add('hidden');
  // Cancelling with nothing built yet would otherwise strand the dropdown
  // on "Custom" with no board and no way to see the builder again except
  // toggling away and back — so fall back to rectangular instead.
  if (!customBoard) {
    boardType = 'rectangular';
    $('boardTypeSel').value = 'rectangular';
    $('boardNavRow').classList.remove('hidden');
    $('randomBtn').classList.remove('hidden');
    $('buildCustomBtn').classList.add('hidden');
    $('customBoardStatus').classList.add('hidden');
    renderPreview();
  }
};

$('randomBoardBtn').onclick = () => {
  builder.clear();
  builder.randomFill();
  selectedPieceIdx = null;
  hoverOrigin = null;
  renderBuilderCanvas();
  updateBuilderUI();
};

$('clearBoardBtn').onclick = () => {
  builder.clear();
  selectedPieceIdx = null;
  hoverOrigin = null;
  renderBuilderCanvas();
  updateBuilderUI();
};

$('playWithBoardBtn').onclick = () => {
  if (!builder.isValid()) return;
  customBoard = builder.toLayout();
  boardType = 'custom';
  builder = null;
  $('boardBuilderModal').classList.add('hidden');
  $('boardTypeSel').value = 'custom';
  $('boardNavRow').classList.add('hidden');
  $('randomBtn').classList.add('hidden');
  $('buildCustomBtn').classList.remove('hidden');
  $('customBoardStatus').classList.remove('hidden');
  $('customBoardStatus').textContent = `Custom board ready (${customBoard.rows}×${customBoard.cols})`;
  renderPreview();
};

function gameOptions() {
  const opts = {
    level: +$('levelSel').value,
    boardType,
    boardIndex: boardType === 'custom' ? -1 : boardChoice, // -1 = server/local picks at random
    firstColour: $('firstSel').value, // 'random' | 'red' | 'black'
    marbles: marbleCount,             // host's choice governs in net play
  };
  if (boardType === 'custom' && customBoard) opts.customBoard = customBoard;
  return opts;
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

$('botBtn').onclick = async () => {
  mode = 'bot';
  botDifficulty = +$('diffRange').value;
  await ensureLayouts();
  newSoloGame();
};

// Covers both local modes. In 'bot' the human is always Red and the CPU is
// Black — the "First move" setting still decides who actually starts, so
// picking Black there is how you play second.
function newSoloGame() {
  const o = gameOptions();
  level = o.level;
  let layout;
  if (o.boardType === 'custom' && o.customBoard) {
    layout = o.customBoard;
  } else {
    const list = o.boardType === 'nonRectangular' ? layoutsNonRect : layoutsRect;
    layout = o.boardIndex >= 0
      ? list[o.boardIndex]
      : list[Math.floor(Math.random() * list.length)];
  }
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
  // Belt-and-braces: a game can start (rematch, opponent action, etc.)
  // while the builder happens to still be open — never leave it stacked
  // on top of a live board.
  $('boardBuilderModal').classList.add('hidden');
  builder = null;

  $('lobby').classList.add('hidden');
  $('app').classList.remove('hidden');
  $('overlay').classList.add('hidden');
  $('showResultsBtn').classList.add('hidden');

  const toggles = $('advancedToggles');
  toggles.classList.toggle('hidden', level < 1);
  $('toggleChainsRow').classList.toggle('hidden', level < 2);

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

$('toggleArea').onchange = () => refresh();
$('toggleChains').onchange = () => refresh();

function refresh() {
  legalSet = new Set(G.legalMoves(state).map(m => key(m.r, m.c)));
  const mine = myTurn();
  $('board').classList.toggle('notmine', !mine);

  // Blocked-panel markers: the last two moves' panels are exactly what's
  // off-limits next turn (mirrors blockedPanels() in game.js), coloured by
  // whoever played there.
  const blockedByPanel = new Map(); // panelId -> colour
  for (const h of state.history.slice(-2)) blockedByPanel.set(h.panelId, h.colour);

  // Advanced-rule highlight sets, per colour, only computed when the toggle
  // is on and the current level actually scores that category — otherwise
  // this is dead work on every move.
  let areaRed = new Set(), areaBlack = new Set();
  let chainRed = new Set(), chainBlack = new Set();
  if (level >= 1 && $('toggleArea').checked) {
    areaRed = G.largestAreaCells(state, G.RED);
    areaBlack = G.largestAreaCells(state, G.BLACK);
  }
  if (level >= 2 && $('toggleChains').checked) {
    for (const cells of G.chainCellsMap(state, G.RED).values())
      for (const i of cells) chainRed.add(i);
    for (const cells of G.chainCellsMap(state, G.BLACK).values())
      for (const i of cells) chainBlack.add(i);
  }

  for (const el of $('board').children) {
    const r = +el.dataset.r, c = +el.dataset.c;
    const cell = state.cells[r * state.cols + c];
    if (!cell) continue;

    const cellIdx = r * state.cols + c;
    const hole = el.children[0];

    el.classList.remove('prev-red', 'prev-black');
    const blockedColour = cell && blockedByPanel.get(cell.panelId);
    if (blockedColour === G.RED) el.classList.add('prev-red');
    else if (blockedColour === G.BLACK) el.classList.add('prev-black');

    el.classList.toggle('areaRed', areaRed.has(cellIdx));
    el.classList.toggle('areaBlack', areaBlack.has(cellIdx));
    el.classList.toggle('chainRed', chainRed.has(cellIdx));
    el.classList.toggle('chainBlack', chainBlack.has(cellIdx));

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
