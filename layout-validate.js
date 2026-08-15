// Validates a candidate board layout against the fixed Kulami panel set:
//   4x (2x3 / 3x2), 5x (2x2), 4x (1x3 / 3x1), 4x (1x2 / 2x1)
// A layout is legal if every one of those 17 panels is placed exactly once,
// in-bounds, axis-aligned, and none overlap. Rectangularity is NOT required
// — the rulebook explicitly allows irregular fields (holes/gaps), which is
// exactly what "custom board" and the non-rectangular preloaded set use.
//
// No I/O, no DOM — safe to import from the browser client, the Node
// server, and the Worker.

const REQUIRED_COUNTS = { '2x3': 4, '2x2': 5, '1x3': 4, '1x2': 4 };
const MAX_DIM = 12; // sanity ceiling for rows/cols on a hand-built board

function pieceKey(h, w) {
  const a = Math.min(h, w), b = Math.max(h, w);
  return `${a}x${b}`;
}

// Returns { ok:true } or { ok:false, reason } — reason is short and safe
// to surface in the editor UI as-is.
function validateLayout(layout) {
  if (!layout || typeof layout !== 'object') return fail('no layout');
  const { rows, cols, panels } = layout;
  if (!Number.isInteger(rows) || !Number.isInteger(cols)) return fail('bad dimensions');
  if (rows < 1 || cols < 1 || rows > MAX_DIM || cols > MAX_DIM) return fail('board too large');
  if (!Array.isArray(panels)) return fail('no panels');

  const counts = {};
  const occ = new Array(rows * cols).fill(-1);

  for (const p of panels) {
    if (!p || !Number.isInteger(p.r) || !Number.isInteger(p.c) ||
        !Number.isInteger(p.h) || !Number.isInteger(p.w) ||
        p.h < 1 || p.w < 1) return fail('malformed panel');

    const key = pieceKey(p.h, p.w);
    if (!(key in REQUIRED_COUNTS)) return fail(`not a real panel size: ${p.h}x${p.w}`);
    counts[key] = (counts[key] || 0) + 1;

    if (p.r < 0 || p.c < 0 || p.r + p.h > rows || p.c + p.w > cols)
      return fail('panel out of bounds');

    for (let r = p.r; r < p.r + p.h; r++)
      for (let c = p.c; c < p.c + p.w; c++) {
        const k = r * cols + c;
        if (occ[k] !== -1) return fail('panels overlap');
        occ[k] = 1;
      }
  }

  for (const key of Object.keys(REQUIRED_COUNTS))
    if ((counts[key] || 0) !== REQUIRED_COUNTS[key])
      return fail(`need ${REQUIRED_COUNTS[key]}× ${key} panels, have ${counts[key] || 0}`);

  if (panels.length !== 17) return fail('need all 17 panels placed');

  return { ok: true };
}

function fail(reason) { return { ok: false, reason }; }

// Convenience boolean form for call sites (e.g. rooms.js) that only care
// pass/fail, not why.
function isValidLayout(layout) { return validateLayout(layout).ok; }

if (typeof window !== 'undefined') {
  globalThis.KulamiLayoutValidate = { validateLayout, isValidLayout, REQUIRED_COUNTS };
}

export { validateLayout, isValidLayout, REQUIRED_COUNTS };
