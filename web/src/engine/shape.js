// Piece shapes: each side of a jigsaw piece is a knob (sticks out), a hole (goes in) or flat (puzzle border).
// Plain pieces (sky, water) can't be placed by their picture alone; their shape narrows down where they fit.
//
// Sides are listed as [top, right, bottom, left]. In a piece's own frame (from the segmenter), "right" is
// along +u = (cos a, sin a) and "bottom" along +v = (-sin a, cos a).

import { inMask } from './segmenter.js';

export const KNOB = 'knob', HOLE = 'hole', FLAT = 'flat';
export const SIDES = ['top', 'right', 'bottom', 'left'];

/** Unit (u, v) direction of each side in a piece's own frame. */
const DIRS = [[0, -1], [1, 0], [0, 1], [-1, 0]];

/**
 * Reads the four sides of a segmented piece from its outline.
 * A knob shows as piece just outside the middle of the body's edge; a hole as no piece just inside it.
 * @returns {{sides: (string|null)[], certainty: number[]}} sides in the piece's frame (null = unclear);
 *   certainty 0..1 per side
 */
export function pieceSides(p) {
  const b = p.bodySize;
  const cu = Math.cos(p.angle), su = Math.sin(p.angle);
  const at = (u, v) => inMask(p, p.cx + u * cu - v * su, p.cy + u * su + v * cu);
  // Fraction of sample points (across the middle of the side) that are inside the piece.
  const fill = (k, depth) => {
    const [du, dv] = DIRS[k];
    let n = 0, hit = 0;
    for (const t of [-0.12, -0.06, 0, 0.06, 0.12]) {
      const along = t * b, out = depth * b;
      // Point at `depth` from the body's edge (positive = outside), offset `along` along the edge.
      const u = du * (b / 2 + out) + (dv !== 0 ? along : 0);
      const v = dv * (b / 2 + out) + (du !== 0 ? along : 0);
      n++;
      if (at(u, v)) hit++;
    }
    return hit / n;
  };
  const sides = [], certainty = [];
  for (let k = 0; k < 4; k++) {
    // Several depths, so a body square that's a little off-centre still finds the knob or hole.
    const outside = Math.max(...[0.08, 0.13, 0.18, 0.23].map((d) => fill(k, d))); // knobs reach ~0.3 body out
    const inside = Math.min(...[-0.08, -0.13, -0.18, -0.23].map((d) => fill(k, d))); // holes ~0.3 body in
    if (outside >= 0.6 && inside >= 0.6) { sides.push(KNOB); certainty.push(outside); }
    else if (inside <= 0.4 && outside <= 0.4) { sides.push(HOLE); certainty.push(1 - inside); }
    // A piece cut apart from a touching neighbour has a straight cut there that looks just like a flat side.
    else if (outside <= 0.1 && inside >= 0.9 && !p.split) { sides.push(FLAT); certainty.push(Math.min(1 - outside, inside)); }
    else { sides.push(null); certainty.push(0); } // unclear: don't let it rule anything out
  }
  return { sides, certainty };
}

/**
 * Sides in the puzzle's frame for a piece turned by q quarter turns (the locator's convention: piece offset
 * (u, v) lands at rot_q(u, v) in the puzzle, and each quarter turn moves top -> right -> bottom -> left).
 */
export function rotateSides(sides, q) {
  const out = new Array(4);
  for (let k = 0; k < 4; k++) out[(k + q) & 3] = sides[k];
  return out;
}

/** The shape a side needs to fit against a neighbour's side: knob <-> hole; flat only against nothing. */
export const complement = (s) => (s === KNOB ? HOLE : s === HOLE ? KNOB : FLAT);

/**
 * Does a piece with `sides` (puzzle frame) fit a slot whose requirements are `need` ([top, right, bottom,
 * left], each KNOB/HOLE/FLAT)? A null on either side means "unknown" and never rules a fit out.
 */
export function fits(sides, need) {
  for (let k = 0; k < 4; k++) if (need[k] && sides[k] && sides[k] !== need[k]) return false;
  return true;
}

// ───────────── Open slots on the assembled puzzle ─────────────

const SRGB = new Float32Array(256).map((_, i) => { const c = i / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
const fLab = (t) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);

/** Lab colour of photo pixel (x, y), averaged over a 3x3 patch. */
function labAt(img, x, y) {
  let r = 0, g = 0, b = 0, n = 0;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const px = Math.round(x) + dx, py = Math.round(y) + dy;
    if (px < 0 || py < 0 || px >= img.width || py >= img.height) continue;
    const i = (py * img.width + px) * 4;
    r += SRGB[img.data[i]]; g += SRGB[img.data[i + 1]]; b += SRGB[img.data[i + 2]]; n++;
  }
  if (!n) return null;
  r /= n; g /= n; b /= n;
  const fx = fLab((0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047), fy = fLab(0.2126 * r + 0.7152 * g + 0.0722 * b);
  const fz = fLab((0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883);
  return { l: 116 * fy - 16, a: 500 * (fx - fy), b: 200 * (fy - fz) };
}

/**
 * For every empty cell next to the assembled puzzle, the side shapes a piece needs to fit there, read from the
 * table photo. [top, right, bottom, left]: KNOB / HOLE / FLAT, or null where unknown (no placed neighbour, or
 * unclear). A placed neighbour's knob poking into the cell means the piece needs a hole on that side; mat
 * showing inside the neighbour's edge (its hole) means it needs a knob; the puzzle's outer edge means flat.
 * @param photo RgbaImage of the table; H maps puzzle cell coordinates (col, row) to its pixels
 * @param background mat colour {l, a, b}; threshold: Lab distance above which a pixel is piece, not mat
 * @returns Map "c,r" -> need array
 */
export function slotShapes({ photo, H, placed, grid, background, threshold }) {
  const toPhoto = (u, v) => {
    const w = H[6] * u + H[7] * v + H[8];
    return { x: (H[0] * u + H[1] * v + H[2]) / w, y: (H[3] * u + H[4] * v + H[5]) / w };
  };
  const isPiece = (u, v) => {
    const q = toPhoto(u, v), c = labAt(photo, q.x, q.y);
    if (!c) return false;
    const lw = background.l < 25 ? 1 : 0.6; // same weighting as the piece finder (segmenter.js)
    return Math.hypot((c.l - background.l) * lw, c.a - background.a, c.b - background.b) > threshold;
  };
  // Fraction of piece pixels along a short line across the middle of the shared edge.
  // (u0, v0): the edge's midpoint; (nu, nv): unit normal pointing into the empty cell; `depth` along it
  // (negative = into the neighbour); `along` = offset along the edge.
  const frac = (u0, v0, nu, nv, depth, along) => {
    let hit = 0, n = 0;
    for (const t of [-0.06, 0, 0.06]) {
      const a = along + t;
      if (isPiece(u0 + nu * depth - nv * a, v0 + nv * depth + nu * a)) hit++;
      n++;
    }
    return hit / n;
  };
  const key = (c, r) => `${c},${r}`;
  const out = new Map();
  // Side k of a cell: [top, right, bottom, left] -> neighbour offset and the edge midpoint offset.
  const SIDE = [[0, -1], [1, 0], [0, 1], [-1, 0]];
  for (let r = 0; r < grid.rows; r++) for (let c = 0; c < grid.cols; c++) {
    if (placed.has(key(c, r))) continue;
    const need = [null, null, null, null];
    let next = false;
    SIDE.forEach(([dc, dr], k) => {
      const nc = c + dc, nr = r + dr;
      if (nc < 0 || nr < 0 || nc >= grid.cols || nr >= grid.rows) { need[k] = FLAT; return; }
      if (!placed.has(key(nc, nr))) return;
      next = true;
      // Edge midpoint, and the normal pointing from the neighbour into this (empty) cell.
      const u0 = c + 0.5 + dc * 0.5, v0 = r + 0.5 + dr * 0.5, nu = -dc, nv = -dr;
      const at = (depth, along) => isPiece(u0 + nu * depth - nv * along, v0 + nv * depth + nu * along);
      // Trace the neighbour's outline along the edge: for each position along it, how far its piece reaches
      // into this cell (walking out from inside the neighbour until the mat). The grid can be a fraction of a
      // piece off, so look across a wider stretch than one cell and judge relative to the outline itself.
      const height = [];
      for (let a = -0.7; a <= 0.701; a += 0.05) {
        let h = null;
        for (let d = -0.45; d <= 1.0; d += 0.025) if (!at(d, a)) { h = d; break; }
        height.push({ a, h });
      }
      const known = height.filter((p) => p.h !== null && p.h > -0.44);
      if (known.length < height.length * 0.6) return; // no clear outline (e.g. loose pieces lying across it)
      const sorted = known.map((p) => p.h).sort((x, y) => x - y);
      const base = sorted[sorted.length >> 1]; // the straight part of the edge
      const mid = known.filter((p) => Math.abs(p.a) <= 0.35);
      if (mid.length === 0) return;
      const up = Math.max(...mid.map((p) => p.h)) - base, down = base - Math.min(...mid.map((p) => p.h));
      // A knob sticks out ~0.25-0.35 of a piece; anything much more is probably a loose piece lying there.
      if (up >= 0.15 && up <= 0.45 && down < 0.1) need[k] = HOLE;
      else if (down >= 0.15 && up < 0.1) need[k] = KNOB;
    });
    if (next) out.set(key(c, r), need);
  }
  return out;
}
