// In-browser builder for custom Kulami layouts. Pure state + validation;
// main.js owns all rendering and DOM wiring.

const PIECES = [
  { w: 2, h: 3, count: 4 },
  { w: 2, h: 2, count: 5 },
  { w: 1, h: 3, count: 4 },
  { w: 1, h: 2, count: 4 },
];

const TARGET_CELLS = 64;
const TARGET_PANELS = 17;

export class BoardBuilder {
  constructor(rows = 8, cols = 8) {
    this.rows = rows;
    this.cols = cols;
    this.grid = Array(rows * cols).fill(-1);
    this.panels = [];
    this.pieces = PIECES.map(p => ({ ...p, placed: 0 }));
  }

  canPlace(r, c, h, w) {
    if (r < 0 || c < 0 || r + h > this.rows || c + w > this.cols) return false;
    for (let i = r; i < r + h; i++)
      for (let j = c; j < c + w; j++)
        if (this.grid[i * this.cols + j] !== -1) return false;
    return true;
  }

  place(r, c, h, w, pieceIndex) {
    if (!this.canPlace(r, c, h, w)) return false;
    const panelId = this.panels.length;
    for (let i = r; i < r + h; i++)
      for (let j = c; j < c + w; j++)
        this.grid[i * this.cols + j] = panelId;

    this.panels.push({ id: panelId, r, c, h, w, area: h * w, pieceType: pieceIndex });
    this.pieces[pieceIndex].placed++;
    return true;
  }

  removePanelAt(r, c) {
    const panelId = this.grid[r * this.cols + c];
    if (panelId === -1) return false;
    const panel = this.panels[panelId];
    if (!panel) return false;

    for (let i = panel.r; i < panel.r + panel.h; i++)
      for (let j = panel.c; j < panel.c + panel.w; j++)
        this.grid[i * this.cols + j] = -1;

    this.pieces[panel.pieceType].placed--;
    this.panels[panelId] = null;
    return true;
  }

  compact() {
    const newGrid = Array(this.rows * this.cols).fill(-1);
    const newPanels = [];
    for (const panel of this.panels) {
      if (!panel) continue;
      const newId = newPanels.length;
      newPanels.push({ ...panel, id: newId });
      for (let i = panel.r; i < panel.r + panel.h; i++)
        for (let j = panel.c; j < panel.c + panel.w; j++)
          newGrid[i * this.cols + j] = newId;
    }
    this.grid = newGrid;
    this.panels = newPanels;
  }

  isValid() {
    const totalPlaced = this.pieces.reduce((sum, p) => sum + p.placed, 0);
    if (totalPlaced !== TARGET_PANELS) return false;
    if (this.grid.some(v => v === -1)) return false;
    if (this.grid.length !== TARGET_CELLS) return false;
    return true;
  }

  toLayout() {
    if (!this.isValid()) return null;
    this.compact();
    return {
      rows: this.rows,
      cols: this.cols,
      panels: this.panels.map(({ id, r, c, h, w, area }) => ({ id, r, c, h, w, area })),
    };
  }

  clear() {
    this.grid.fill(-1);
    this.panels = [];
    this.pieces = PIECES.map(p => ({ ...p, placed: 0 }));
  }

  getStats() {
    const placed = this.pieces.reduce((sum, p) => sum + p.placed, 0);
    const filledCells = this.grid.filter(v => v !== -1).length;
    return { panels: placed, cells: filledCells, remaining: TARGET_CELLS - filledCells };
  }

  // Greedy random fill — used by "Auto-fill". Not guaranteed to reach a
  // complete 17/64 board (greedy packing can paint itself into a corner);
  // the player can always Clear and retry, or finish the rest by hand.
  randomFill() {
    while (this.getStats().cells < TARGET_CELLS) {
      let placed = false;
      const remaining = this.pieces
        .map((p, i) => ({ ...p, idx: i }))
        .filter(p => p.placed < p.count);

      for (const piece of remaining) {
        for (let attempt = 0; attempt < 30; attempt++) {
          const flip = Math.random() < 0.5;
          const h = flip ? piece.w : piece.h;
          const w = flip ? piece.h : piece.w;
          const r = Math.floor(Math.random() * (this.rows - h + 1));
          const c = Math.floor(Math.random() * (this.cols - w + 1));
          if (this.canPlace(r, c, h, w)) {
            this.place(r, c, h, w, piece.idx);
            placed = true;
            break;
          }
        }
        if (placed) break;
      }
      if (!placed) break; // no piece fits anywhere remaining — stop and let the player finish
    }
  }
}

export default BoardBuilder;
