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
/**
 * Least-squares plane d = a0 + a1 u + a2 v through measured shifts (robust: drops points more than 0.12 off and
 * refits), added to the current correction `prev`. Null when there are too few points to trust.
 */
function fitPlane(pts, prev) {
  if (pts.length < 8) return null;
  let use = pts, coef = null;
  for (let it = 0; it < 3; it++) {
    // Normal equations for [1, u, v] (u, v centred for conditioning).
    const mu = use.reduce((s, p) => s + p.u, 0) / use.length, mv = use.reduce((s, p) => s + p.v, 0) / use.length;
    const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], b = [0, 0, 0];
    for (const p of use) {
      const x = [1, p.u - mu, p.v - mv];
      for (let i = 0; i < 3; i++) { b[i] += x[i] * p.d; for (let j = 0; j < 3; j++) A[i][j] += x[i] * x[j]; }
    }
    // Weak pull towards no tilt, so a line of points along one side doesn't make the fit swing.
    A[1][1] += 1; A[2][2] += 1;
    const sol = solve3(A, b);
    if (!sol) return null;
    coef = [sol[0] - sol[1] * mu - sol[2] * mv, sol[1], sol[2]];
    const keep = pts.filter((p) => Math.abs(coef[0] + coef[1] * p.u + coef[2] * p.v - p.d) < 0.12);
    if (keep.length < 8 || keep.length === use.length) break;
    use = keep;
  }
  return [prev[0] + coef[0], prev[1] + coef[1], prev[2] + coef[2]];
}

function solve3(A, b) {
  const M = A.map((row, i) => [...row, b[i]]);
  for (let i = 0; i < 3; i++) {
    let p = i;
    for (let r = i + 1; r < 3; r++) if (Math.abs(M[r][i]) > Math.abs(M[p][i])) p = r;
    if (Math.abs(M[p][i]) < 1e-9) return null;
    [M[i], M[p]] = [M[p], M[i]];
    for (let r = 0; r < 3; r++) if (r !== i) { const f = M[r][i] / M[i][i]; for (let c = i; c < 4; c++) M[r][c] -= f * M[i][c]; }
  }
  return M.map((row, i) => row[3] / row[i]);
}

/** Smallest connected group of placed cells whose outlines are used for open slots. */
const MIN_PART = 6;

export function slotShapes({ photo, H, placed, grid, background, threshold, fitGrid = true }) {
  // Correction of the board's grid to where the pieces really are (fitted below): puzzle (u, v) lies at grid
  // position (u + du(u, v), v + dv(u, v)).
  let field = { u: [0, 0, 0], v: [0, 0, 0] };
  const shiftAt = (f, u, v) => f[0] + f[1] * u + f[2] * v;
  const toPhoto = (u0, v0) => {
    const u = u0 + shiftAt(field.u, u0, v0), v = v0 + shiftAt(field.v, u0, v0);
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
  // Side k of a cell: [top, right, bottom, left] -> neighbour offset and the edge midpoint offset.
  const SIDE = [[0, -1], [1, 0], [0, 1], [-1, 0]];
  // Only trust neighbours in a sizeable connected part of the assembled puzzle: a lone "placed" cell or two
  // in the middle is usually a loose piece lying where the puzzle will be, not part of it.
  const trusted = new Set();
  const seen = new Set();
  for (const start of placed) {
    if (seen.has(start)) continue;
    const comp = [start], queue = [start];
    seen.add(start);
    while (queue.length) {
      const [c, r] = queue.pop().split(',').map(Number);
      for (const [dc, dr] of SIDE) {
        const k = key(c + dc, r + dr);
        if (placed.has(k) && !seen.has(k)) { seen.add(k); comp.push(k); queue.push(k); }
      }
    }
    if (comp.length >= MIN_PART) for (const k of comp) trusted.add(k);
  }
  // A loose piece lying against the inside of the assembled border can look placed and joins its group: drop
  // cells that hang on by one side only (repeatedly, so short chains go too). Cells on the puzzle's outer edge
  // stay: the border itself is a chain. (Issue #6.)
  const onOuterEdge = (c, r) => c === 0 || r === 0 || c === grid.cols - 1 || r === grid.rows - 1;
  for (let changed = true; changed;) {
    changed = false;
    for (const k of [...trusted]) {
      const [c, r] = k.split(',').map(Number);
      if (onOuterEdge(c, r)) continue;
      const n = SIDE.filter(([dc, dr]) => trusted.has(key(c + dc, r + dr))).length;
      if (n < 2) { trusted.delete(k); changed = true; }
    }
  }
  // Trace the neighbours' outlines along each open slot's sides.
  const trace = () => {
  const slots = [];
  for (let r = 0; r < grid.rows; r++) for (let c = 0; c < grid.cols; c++) {
    if (placed.has(key(c, r))) continue;
    const need = [null, null, null, null], traced = [];
    let next = false;
    SIDE.forEach(([dc, dr], k) => {
      const nc = c + dc, nr = r + dr;
      if (nc < 0 || nr < 0 || nc >= grid.cols || nr >= grid.rows) { need[k] = FLAT; return; }
      if (!trusted.has(key(nc, nr))) return;
      next = true;
      // Edge midpoint, and the normal pointing from the neighbour into this (empty) cell.
      const u0 = c + 0.5 + dc * 0.5, v0 = r + 0.5 + dr * 0.5, nu = -dc, nv = -dr;
      const at = (depth, along) => isPiece(u0 + nu * depth - nv * along, v0 + nv * depth + nu * along);
      // Trace the neighbour's outline along the edge: for each position along it, how far its piece reaches
      // into this cell (walking out from inside the neighbour until the mat). The grid can be a fraction of a
      // piece off, so look across a wider stretch than one cell and judge relative to the outline itself.
      const height = [];
      for (let i = 0; i <= 56; i++) {
        const a = -0.7 + i * 0.025;
        let h = null;
        for (let d = -0.45; d <= 1.0; d += 0.025) if (!at(d, a)) { h = d; break; }
        height.push(h !== null && h > -0.44 ? h : null);
      }
      const known = height.filter((h) => h !== null);
      if (known.length < height.length * 0.6) return; // no clear outline (e.g. loose pieces lying across it)
      const sorted = known.slice().sort((x, y) => x - y);
      const base = sorted[sorted.length >> 1]; // the straight part of the edge
      traced.push({ k, nu, nv, height, base });
    });
    if (next) slots.push({ c, r, need, traced });
  }
  return slots;
  };
  // Where the real pieces sit relative to the grid (cell units): each traced straight edge says how far the
  // pieces in that row or column are shifted across it (left/right sides: in u, top/bottom: in v).
  const shiftOf = ({ k, base }) => (k === 3 || k === 0 ? base : -base);
  let slots = trace();
  // The board's grid comes from the outline of the assembled puzzle and the layout, so it drifts by a fraction
  // of a piece across the board (pieces aren't all exactly the same size). Fit a smooth (linear) correction to
  // the straight edges of the placed pieces, re-trace, and repeat once: shifts beyond the tracing window show
  // up only after the first correction.
  for (let round = 0; fitGrid && round < 2; round++) {
    const pts = { u: [], v: [] };
    for (const { c, r, traced } of slots) for (const t of traced) {
      const [dc, dr] = SIDE[t.k];
      const u = c + 0.5 + dc * 0.5, v = r + 0.5 + dr * 0.5;
      pts[t.k % 2 ? 'u' : 'v'].push({ u, v, d: shiftOf(t) });
    }
    const next = { u: fitPlane(pts.u, field.u), v: fitPlane(pts.v, field.v) };
    if (!next.u && !next.v) break;
    field = { u: next.u ?? field.u, v: next.v ?? field.v };
    slots = trace();
  }
  // Where the real pieces sit relative to the grid (cell units): each traced straight edge says how far the
  // pieces in that row or column are shifted across it. The left/right sides give the shift in u, top/bottom
  // in v. Shifts along an edge move its knob along it, so read outlines at the shifted position.
  const all = { u: [], v: [] };
  for (const s of slots) for (const t of s.traced) all[t.k % 2 ? 'u' : 'v'].push(shiftOf(t));
  const med = (xs) => (xs.length ? xs.slice().sort((x, y) => x - y)[xs.length >> 1] : 0);
  const clamp = (x) => Math.max(-0.3, Math.min(0.3, x));
  const global = { u: med(all.u), v: med(all.v) };
  const out = new Map();
  for (const { c, r, need, traced } of slots) {
    const mine = { u: traced.filter((t) => t.k % 2).map(shiftOf), v: traced.filter((t) => t.k % 2 === 0).map(shiftOf) };
    const du = clamp(mine.u.length ? mine.u.reduce((x, y) => x + y) / mine.u.length : global.u);
    const dv = clamp(mine.v.length ? mine.v.reduce((x, y) => x + y) / mine.v.length : global.v);
    need.offset = { du, dv };
    for (const { k, nu, nv, height, base } of traced) {
      const shift = du * -nv + dv * nu; // the offset's component along this side
      const hAt = (a) => { const i = Math.round((a + shift + 0.7) / 0.025); return i >= 0 && i < height.length ? height[i] : null; };
      // The neighbour's outline over the middle of the edge, relative to its straight part: how far it
      // intrudes into this cell (+) or dips back (-), at positions PROFILE_AT along the edge (null = unknown).
      need.profiles ??= [null, null, null, null];
      need.profiles[k] = PROFILE_AT.map((pa) => { const h = hAt(pa); return h === null ? null : h - base; });
      const mid = [];
      for (let a = -0.35; a <= 0.351; a += 0.025) { const h = hAt(a); if (h !== null) mid.push(h); }
      if (mid.length === 0) continue;
      const up = Math.max(...mid) - base, down = base - Math.min(...mid);
      // A knob sticks out ~0.25-0.35 of a piece; anything much more is probably a loose piece lying there.
      if (up >= 0.15 && up <= 0.45 && down < 0.1) need[k] = HOLE;
      else if (down >= 0.15 && up < 0.1) need[k] = KNOB;
    }
    out.set(key(c, r), need);
  }
  out.gridShift = field; // the fitted correction, for diagnostics
  return out;
}

// ───────────── Side outlines (finer than knob / hole / flat) ─────────────

/**
 * Positions along a side where outlines are compared, in piece widths from the side's middle. "Along" runs
 * in the direction of the side's outward normal turned a quarter turn anticlockwise, i.e. (n.y, -n.x).
 */
export const PROFILE_AT = Array.from({ length: 33 }, (_, i) => -0.4 + i * 0.025);

/** Full outline of a binary mask (Moore-neighbour tracing, clockwise in image coordinates), as [x, y] points. */
function traceContour(mask, w, h) {
  let start = -1;
  for (let i = 0; i < mask.length; i++) if (mask[i]) { start = i; break; }
  if (start < 0) return [];
  const dirs = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
  const at = (x, y) => x >= 0 && y >= 0 && x < w && y < h && mask[y * w + x];
  const pts = [];
  let x = start % w, y = (start / w) | 0, dir = 6;
  const sx = x, sy = y;
  for (let steps = 0; steps < 8 * (w + h) * 4; steps++) {
    pts.push([x, y]);
    let found = false;
    for (let k = 0; k < 8; k++) {
      const d = (dir + 6 + k) % 8;
      const nx = x + dirs[d][0], ny = y + dirs[d][1];
      if (at(nx, ny)) { x = nx; y = ny; dir = d; found = true; break; }
    }
    if (!found || (x === sx && y === sy && pts.length > 2)) break;
  }
  return pts;
}

/**
 * The outline of each side of a loose piece, measured from the straight line between the side's two corners:
 * how far it reaches out (+, a knob) or in (-, a hole) at each PROFILE_AT position (in side lengths from the
 * middle). The four corners are found on the traced outline near the estimated body square's corners, as the
 * points sticking out furthest along each diagonal (a piece's corners are its body's corners).
 * @returns {{profiles: Array, corners: Array}} profiles: 4 arrays in the piece frame [top, right, bottom,
 *   left] (null entries = unknown) or null per side; corners in image pixels [TL, TR, BR, BL] (piece frame)
 */
export function pieceProfiles(p) {
  const b = p.bodySize;
  const cu = Math.cos(p.angle), su = Math.sin(p.angle);
  const contour = traceContour(p.mask, p.bboxW, p.bboxH).map(([x, y]) => [x + p.bboxX, y + p.bboxY]);
  if (contour.length < 20) return { profiles: [null, null, null, null], corners: null };
  // Piece-frame coordinates (u, v) of each outline point, relative to the body centre.
  const uv = contour.map(([x, y]) => { const dx = x - p.cx, dy = y - p.cy; return [dx * cu + dy * su, -dx * su + dy * cu]; });
  // How sharply the outline turns at each point (angle between the directions to points a little way back
  // and ahead): a body corner turns ~90 degrees; knob flanks and necks turn gently.
  const N = uv.length, k = Math.max(3, Math.round(contour.length * 0.012));
  const turn = uv.map((pt, i) => {
    const a = uv[(i - k + N) % N], c = uv[(i + k) % N];
    const ax = a[0] - pt[0], ay = a[1] - pt[1], cx = c[0] - pt[0], cy = c[1] - pt[1];
    return Math.acos(Math.max(-1, Math.min(1, (ax * cx + ay * cy) / (Math.hypot(ax, ay) * Math.hypot(cx, cy) || 1))));
  });
  const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([su_, sv]) => {
    let bestI = -1, best = -Infinity;
    uv.forEach(([u, v], i) => {
      // In this quarter of the piece; a sharp turn (knob tips and flanks turn gently); furthest out along the
      // diagonal (necks between knob and body lie further in). The body estimate can be well off for pieces
      // with four knobs, so don't rely on it beyond picking the quarter.
      if (u * su_ < 0.15 * b || v * sv < 0.15 * b) return;
      if (turn[i] > 2.2) return;
      const score = (u * su_ + v * sv) / b - 0.1 * turn[i];
      if (score > best) { best = score; bestI = i; }
    });
    return bestI < 0 ? null : uv[bestI];
  });
  const sideCorners = [[0, 1], [1, 2], [2, 3], [3, 0]]; // top: TL-TR, right: TR-BR, bottom: BR-BL, left: BL-TL
  const profiles = sideCorners.map(([ia, ib], k) => {
    const A = corners[ia], B = corners[ib];
    if (!A || !B) return null;
    const len = Math.hypot(B[0] - A[0], B[1] - A[1]);
    if (len < 0.6 * b || len > 1.4 * b) return null;
    const mid = [(A[0] + B[0]) / 2, (A[1] + B[1]) / 2];
    const [du, dv] = DIRS[k];
    // Outward normal of the line A-B (pointing away from the body centre) and the "along" direction.
    let n = [(B[1] - A[1]) / len, -(B[0] - A[0]) / len];
    if (n[0] * du + n[1] * dv < 0) n = [-n[0], -n[1]];
    const al = [n[1], -n[0]];
    // Outline points near this side, binned along it; knobs: furthest out, holes: furthest in.
    const bins = PROFILE_AT.map(() => ({ max: -Infinity, min: Infinity, n: 0 }));
    for (const [u, v] of uv) {
      const rx = u - mid[0], ry = v - mid[1];
      const along = (rx * al[0] + ry * al[1]) / len, out = (rx * n[0] + ry * n[1]) / len;
      if (out < -0.45 || out > 0.45) continue;
      // Only points belonging to this side: in its sector of the piece (between the diagonals).
      if (u * du + v * dv < Math.abs(u * dv) + Math.abs(v * du)) continue;
      const i = Math.round((along - PROFILE_AT[0]) / 0.025);
      if (i < 0 || i >= bins.length) continue;
      bins[i].max = Math.max(bins[i].max, out); bins[i].min = Math.min(bins[i].min, out); bins[i].n++;
    }
    return bins.map((bn) => (bn.n === 0 ? null : bn.max > 0.05 ? bn.max : bn.min < -0.05 ? bn.min : (bn.max + bn.min) / 2));
  });
  return { profiles, corners: corners.map((c) => c && { x: p.cx + c[0] * cu - c[1] * su, y: p.cy + c[0] * su + c[1] * cu }) };
}

/** The outline a piece side must have to fit against `intrusion` (a slot side's neighbour outline). */
export function wantedOutline(intrusion) {
  return intrusion.map((h) => (h === null ? null : -h));
}

/** A placed piece's side outline as seen from the slot beyond it (reversed direction, sign kept). */
export function asIntrusion(outline) {
  return outline.slice().reverse();
}

/**
 * Mean squared difference between a piece side's outline and the wanted one, allowing a shift along the side
 * (the body square and especially the board's grid can be a little off), each step of shift costing
 * `shiftCost` per (piece width)². Lower is better; null when too little overlaps.
 */
export function outlineDistance(outline, wanted, maxShift = 1, shiftCost = 0) {
  let best = null;
  for (let sh = -maxShift; sh <= maxShift; sh++) {
    let sum = 0, n = 0;
    for (let i = 0; i < outline.length; i++) {
      const j = i + sh;
      if (j < 0 || j >= wanted.length || outline[i] === null || wanted[j] === null) continue;
      sum += (outline[i] - wanted[j]) ** 2;
      n++;
    }
    const step = PROFILE_AT[1] - PROFILE_AT[0];
    const d = sum / n + shiftCost * (sh * step) ** 2;
    if (n >= outline.length * 0.6 && (best === null || d < best)) best = d;
  }
  return best;
}

// ───────────── Checking a placement by shape ─────────────

/** A side outline that is straight (no knob or hole), as a second opinion on a "flat" side reading. */
function flatOutline(profile) {
  if (!profile) return false;
  const known = profile.filter((v) => v !== null);
  return known.length >= profile.length * 0.6 && Math.max(...known.map(Math.abs)) < 0.08;
}

/**
 * Does a piece's shape agree with a placement at cell (col, row) turned q quarter turns, on any cell (open slot
 * next to the assembled puzzle or not)? Uses what is known:
 *  * the puzzle's outer edge needs flat sides, and inner sides can't be flat;
 *  * an open slot's knob/hole needs and its neighbours' outlines (from `slotShapes`).
 * @param {{sides:(string|null)[], profiles:(number[]|null)[]}} shape the piece's sides and side outlines
 * @param {{cols:number, rows:number}} grid
 * @param {(string|null)[] & {profiles?:(number[]|null)[]} | undefined} need the slot's needs, if it is an open slot
 * @param {number} fitLevel side-outline mismatch below this counts as a fit (DEFAULT_PARAMS.outlineFitLevel)
 * `edgeConflict`: disagrees with the puzzle's outer edge (needs only the layout, so it's reliable);
 * `slotConflict`: disagrees with what the slot's neighbours were read to need (depends on the board's grid
 * lining up with the photographed pieces, so it's weaker evidence): on the knobs/holes (`knobConflict`)
 * and/or the outline (`outlineConflict`).
 * @returns {{verdict:'fits'|'mismatch'|null, reasons:string[], edgeConflict:boolean, slotConflict:boolean, knobConflict:boolean, outlineConflict:boolean, outlineFits:boolean, outline:number|null, sidesChecked:number}}
 *   `verdict` null: nothing known to check against.
 */
export function checkPlacement(shape, col, row, q, grid, need, fitLevel, maxShift = 1, shiftCost = 0) {
  const rot = rotateSides(shape.sides, q);
  const reasons = [];
  let checked = 0, outlineSides = 0, worst = 0, sum = 0, edgeFlat = 0, edgeConflict = false, knobConflict = false, outlineConflict = false;
  const SIDE = [[0, -1], [1, 0], [0, 1], [-1, 0]];
  for (let k = 0; k < 4; k++) {
    const nc = col + SIDE[k][0], nr = row + SIDE[k][1];
    const edge = nc < 0 || nr < 0 || nc >= grid.cols || nr >= grid.rows;
    const s = rot[k];
    if (s) {
      checked++;
      if (edge && s === FLAT) edgeFlat++;
      if (edge && s !== FLAT) { edgeConflict = true; reasons.push(`${SIDES[k]} side has a ${s} but the puzzle's edge is there`); }
      else if (!edge && s === FLAT && flatOutline(shape.profiles?.[(k - q + 4) % 4])) { edgeConflict = true; reasons.push(`${SIDES[k]} side is flat but it isn't on the puzzle's edge`); }
      else if (!edge && need?.[k] && need[k] !== s) { knobConflict = true; reasons.push(`${SIDES[k]} side needs a ${need[k]}, the piece has a ${s}`); }
    }
    const intr = need?.profiles?.[k], prof = shape.profiles?.[(k - q + 4) % 4];
    if (intr && prof) {
      const d = outlineDistance(prof, wantedOutline(intr), maxShift, shiftCost);
      if (d !== null) { outlineSides++; sum += d; worst = Math.max(worst, d); }
    }
  }
  // A side outline far off the neighbour's (several times a typical fit) is a clear miss.
  if (outlineSides > 0 && worst > fitLevel * 3) { outlineConflict = true; reasons.push(`a side's outline doesn't follow its neighbour's`); }
  // A fit needs positive evidence: neighbours' outlines followed closely, or flat sides on the puzzle's edge.
  const verdict = reasons.length ? 'mismatch' : (outlineSides > 0 && worst < fitLevel) || edgeFlat > 0 ? 'fits' : null;
  const outlineFits = outlineSides > 0 && worst < fitLevel;
  const slotConflict = knobConflict || outlineConflict;
  return { verdict, reasons, edgeConflict, slotConflict, knobConflict, outlineConflict, outlineFits, outline: outlineSides ? sum / outlineSides : null, worst: outlineSides ? worst : null, sidesChecked: checked + outlineSides };
}
