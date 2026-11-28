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
