// Custom board editor: drag the 17 standard panels onto a blank grid in any
// legal, non-overlapping arrangement — including non-rectangular ones (the
// rulebook explicitly allows gaps/irregular fields). Validity is checked
// with the same layout-validate.js the server uses, so what you see here is
// exactly what will be accepted.
//
// Exposes a tiny global API (window.KulamiEditor) that main.js drives; kept
// as its own module so the drag/drop mechanics don't clutter main.js.

const $ = id => document.getElementById(id);

const GRID = 10; // editor canvas size — matches the non-rect generator's ceiling

// The fixed panel multiset every legal Kulami board must contain.
const PANEL_TYPES = [
  { key: '2x3', h: 2, w: 3, count: 4 },
  { key: '2x2', h: 2, w: 2, count: 5 },
  { key: '1x3', h: 1, w: 3, count: 4 },
  { key: '1x2', h: 1, w: 2, count: 4 },
];

let placed = [];       // [{id, r, c, h, w}]
let nextId = 0;
let dragState = null;  // active pointer drag, either from tray or from a placed panel
let onChangeCb = null;

function freshTray() {
  const out = [];
  const used = {};
  for (const p of placed) {
    const key = pieceKey(p.h, p.w);
    used[key] = (used[key] || 0) + 1;
  }
  for (const t of PANEL_TYPES) {
    const remaining = t.count - (used[t.key] || 0);
    for (let i = 0; i < remaining; i++) out.push({ key: t.key, h: t.h, w: t.w });
  }
  return out;
}

function pieceKey(h, w) {
  const a = Math.min(h, w), b = Math.max(h, w);
  return `${a}x${b}`;
}

function reset() {
  placed = [];
  nextId = 0;
  render();
}

function toLayout() {
  // Trim to the bounding box of what's placed, so the resulting board
  // isn't padded with empty rows/cols from an oversized editor canvas.
  if (!placed.length) return null;
  let minR = GRID, maxR = -1, minC = GRID, maxC = -1;
  for (const p of placed) {
    minR = Math.min(minR, p.r); maxR = Math.max(maxR, p.r + p.h - 1);
    minC = Math.min(minC, p.c); maxC = Math.max(maxC, p.c + p.w - 1);
  }
  const rows = maxR - minR + 1, cols = maxC - minC + 1;
  const panels = placed.map((p, i) => ({
    id: i, r: p.r - minR, c: p.c - minC, h: p.h, w: p.w, area: p.h * p.w,
  }));
  return { rows, cols, panels };
}

function validate() {
  const layout = toLayout();
  if (!layout) return { ok: false, reason: 'Place all 17 panels' };
  if (placed.length < 17) return { ok: false, reason: `${17 - placed.length} panel(s) left to place` };
  return globalThis.KulamiLayoutValidate.validateLayout(layout);
}

function occupancyGrid() {
  const occ = Array.from({ length: GRID }, () => Array(GRID).fill(-1));
  for (const p of placed)
    for (let r = p.r; r < p.r + p.h; r++)
      for (let c = p.c; c < p.c + p.w; c++)
        if (r >= 0 && c >= 0 && r < GRID && c < GRID) occ[r][c] = p.id;
  return occ;
}

function fitsAt(occ, r, c, h, w, excludeId = null) {
  if (r < 0 || c < 0 || r + h > GRID || c + w > GRID) return false;
  for (let i = r; i < r + h; i++)
    for (let j = c; j < c + w; j++) {
      const v = occ[i][j];
      if (v !== -1 && v !== excludeId) return false;
    }
  return true;
}

/* ---------------- rendering ---------------- */

function render() {
  renderGrid();
  renderTray();
  const v = validate();
  $('edStatus').textContent = v.ok
    ? 'Legal board — ready to use.'
    : (placed.length === 17 ? v.reason : `${placed.length}/17 panels placed. ${v.reason || ''}`);
  $('edUse').disabled = !v.ok;
  if (onChangeCb) onChangeCb(v.ok);
}

function renderGrid() {
  const grid = $('edGrid');
  grid.style.gridTemplateColumns = `repeat(${GRID}, 1fr)`;
  grid.style.gridTemplateRows = `repeat(${GRID}, 1fr)`;
  grid.innerHTML = '';
  for (let r = 0; r < GRID; r++)
    for (let c = 0; c < GRID; c++) {
      const d = document.createElement('div');
      d.className = 'edcell';
      d.dataset.r = r; d.dataset.c = c;
      grid.appendChild(d);
    }
  for (const p of placed) grid.appendChild(makePanelEl(p));
}

// Reads the REAL rendered rect of the exact cells a panel spans, rather
// than measuring one cell's size and extrapolating a step across the rest.
// CSS grid doesn't guarantee every `1fr` track is the same integer pixel
// width — leftover sub-pixel remainder gets distributed across tracks, so
// a fixed step multiplied out drifts increasingly off-cell at higher row/
// col indices (the "diagonal" look). Reading the actual top-left and
// bottom-right cells directly is exact regardless of any such rounding.
function cellRect(r, c) {
  const el = $('edGrid').querySelector(`.edcell[data-r="${r}"][data-c="${c}"]`);
  return el ? el.getBoundingClientRect() : null;
}

function positionPanelEl(el, p) {
  const gridEl = $('edGrid');
  const gridBox = gridEl.getBoundingClientRect();
  const topLeft = cellRect(p.r, p.c);
  const bottomRight = cellRect(p.r + p.h - 1, p.c + p.w - 1);
  if (!topLeft || !bottomRight) return;
  const INSET = 2; // small breathing room from the grid lines
  el.style.left = `${topLeft.left - gridBox.left + INSET}px`;
  el.style.top = `${topLeft.top - gridBox.top + INSET}px`;
  el.style.width = `${bottomRight.right - topLeft.left - INSET * 2}px`;
  el.style.height = `${bottomRight.bottom - topLeft.top - INSET * 2}px`;
}

function makePanelEl(p) {
  const el = document.createElement('div');
  el.className = 'edpanel';
  positionPanelEl(el, p);
  el.dataset.id = p.id;
  const dims = document.createElement('span');
  dims.className = 'edpanel-dims';
  dims.textContent = `${p.h}×${p.w}`;
  el.appendChild(dims);
  el.addEventListener('pointerdown', e => startDragPlaced(e, p.id));
  return el;
}

function renderTray() {
  const tray = $('edTray');
  tray.innerHTML = '';
  for (const piece of freshTray()) {
    const el = document.createElement('div');
    el.className = 'traypiece';
    const tg = document.createElement('div');
    tg.className = 'tpgrid';
    tg.style.gridTemplateColumns = `repeat(${piece.w}, 10px)`;
    tg.style.gridTemplateRows = `repeat(${piece.h}, 10px)`;
    for (let i = 0; i < piece.h * piece.w; i++) {
      const c = document.createElement('div');
      c.className = 'tpcell';
      c.style.width = '10px'; c.style.height = '10px';
      tg.appendChild(c);
    }
    el.appendChild(tg);
    const label = document.createElement('div');
    label.className = 'tplabel';
    label.textContent = `${piece.h}×${piece.w}`;
    el.appendChild(label);
    el.addEventListener('pointerdown', e => startDragFromTray(e, piece));
    tray.appendChild(el);
  }
}

/* ---------------- drag/drop (pointer events; works for mouse + touch) ---------------- */

function gridRect() { return $('edGrid').getBoundingClientRect(); }

function cellUnderPointer(x, y) {
  const rect = gridRect();
  const cellSize = rect.width / GRID;
  const c = Math.floor((x - rect.left) / cellSize);
  const r = Math.floor((y - rect.top) / cellSize);
  return { r, c };
}

function clearDropHints() {
  for (const el of $('edGrid').querySelectorAll('.edcell'))
    el.classList.remove('dropok', 'dropbad');
}

function paintDropHint(r, c, h, w, ok) {
  clearDropHints();
  for (let i = r; i < r + h; i++)
    for (let j = c; j < c + w; j++) {
      if (i < 0 || j < 0 || i >= GRID || j >= GRID) continue;
      const el = $('edGrid').querySelector(`.edcell[data-r="${i}"][data-c="${j}"]`);
      if (el) el.classList.add(ok ? 'dropok' : 'dropbad');
    }
}

function startDragFromTray(e, piece) {
  e.preventDefault();
  dragState = { fromTray: true, h: piece.h, w: piece.w, id: null, offsetR: 0, offsetC: 0 };
  attachDragListeners();
}

function startDragPlaced(e, id) {
  e.preventDefault();
  const p = placed.find(x => x.id === id);
  if (!p) return;
  const el = e.currentTarget;
  el.classList.add('dragging');

  // Tap (no meaningful movement) rotates in place; drag moves it. Decided
  // on pointerup by comparing total movement against a real distance
  // threshold — a bare "did any pointermove fire" flag was wrong, since
  // even a stationary tap reliably produces a few sub-pixel pointermove
  // events on real hardware, which made rotation basically never fire.
  const startX = e.clientX, startY = e.clientY;
  const DRAG_THRESHOLD = 6; // px

  dragState = { fromTray: false, h: p.h, w: p.w, id, startX, startY, moved: false,
    onMove: (x, y) => {
      const dx = x - startX, dy = y - startY;
      if (Math.hypot(dx, dy) > DRAG_THRESHOLD) dragState.moved = true;
    },
    onEnd: () => { if (!dragState.moved) rotatePanel(id); },
  };
  attachDragListeners();
}

function rotatePanel(id) {
  const p = placed.find(x => x.id === id);
  if (!p) return;
  const [nh, nw] = [p.w, p.h];
  if (nh === p.h && nw === p.w) return; // square — nothing changes
  const occ = occupancyGrid();
  if (!fitsAt(occ, p.r, p.c, nh, nw, id)) { render(); return; } // snap back silently
  p.h = nh; p.w = nw;
  render();
}

function attachDragListeners() {
  window.addEventListener('pointermove', onDragMove);
  window.addEventListener('pointerup', onDragEnd, { once: true });
  // A pointercancel (system gesture, multi-touch, etc.) never fires
  // pointerup — without this the drag state and its window listeners
  // would leak, and the panel would be stuck mid-drag looking "dragging".
  window.addEventListener('pointercancel', onDragCancel, { once: true });
}

function onDragCancel() {
  window.removeEventListener('pointermove', onDragMove);
  window.removeEventListener('pointerup', onDragEnd);
  clearDropHints();
  for (const el of $('edGrid').querySelectorAll('.edpanel.dragging'))
    el.classList.remove('dragging');
  dragState = null;
}

function onDragMove(e) {
  if (!dragState) return;
  if (dragState.onMove) dragState.onMove(e.clientX, e.clientY);
  const { r, c } = cellUnderPointer(e.clientX, e.clientY);
  const h = dragState.h, w = dragState.w;
  const occ = occupancyGrid();
  const ok = fitsAt(occ, r, c, h, w, dragState.id);
  dragState.lastR = r; dragState.lastC = c; dragState.lastOk = ok;
  paintDropHint(r, c, h, w, ok);
}

function onDragEnd(e) {
  window.removeEventListener('pointermove', onDragMove);
  window.removeEventListener('pointercancel', onDragCancel);
  clearDropHints();
  for (const el of $('edGrid').querySelectorAll('.edpanel.dragging'))
    el.classList.remove('dragging');

  if (!dragState) return;
  const { r, c, h, w, fromTray, id, lastOk, lastR, lastC } = dragState;

  if (fromTray) {
    if (lastOk) placed.push({ id: nextId++, r: lastR, c: lastC, h, w });
  } else if (dragState.onEnd) {
    dragState.onEnd();
    if (lastOk && (lastR !== undefined)) {
      const p = placed.find(x => x.id === id);
      if (p) { p.r = lastR; p.c = lastC; }
    }
  }
  dragState = null;
  render();
}

function repositionPanels() {
  const grid = $('edGrid');
  for (const el of grid.querySelectorAll('.edpanel')) {
    const p = placed.find(x => x.id === +el.dataset.id);
    if (p) positionPanelEl(el, p);
  }
}

let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(repositionPanels, 100);
});

/* ---------------- public API ---------------- */

function init({ onChange } = {}) {
  onChangeCb = onChange || null;
  reset();
}

function removeSelected() { /* reserved: not currently wired to a control */ }

const KulamiEditor = { init, reset, toLayout, validate };
globalThis.KulamiEditor = KulamiEditor;
export default KulamiEditor;
