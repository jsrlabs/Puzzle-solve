// Texture comparison: does the piece's pattern (stripes, dots, siding, bricks...) look like the box picture at a
// candidate spot? Colour samples on a grid miss fine patterns, so two areas of the same colour score alike (issue
// #3: a dotted red piece sent to a red barn wall with horizontal siding).
//
// The descriptor is a histogram of lightness-gradient orientations over the piece's body (which way the detail
// runs), plus how strong the detail is. Both are measured in the piece's own frame, so the four rotations are
// handled by measuring the box picture along the rotated axes. Histograms don't care exactly where each dot or
// stripe is, so a spot that is a pixel or two off still compares fairly.

const GRID = 16; // gradient positions per side over the sampled part of the body
const BINS = 8; // orientation bins over 0..180°
const STEP = 0.035; // finite-difference step, in piece widths

/** Number of regions per side the body is split into, each with its own histogram (where the detail is). */
const REGIONS = 1; // 2 or 3 measured no better on the real photos

/**
 * Orientation histograms (one per region, normalised over all of them together) and mean gradient strength,
 * from gradients (gu, gv) at positions (us, vs) in the piece's frame.
 */
function describe(gus, gvs, us, vs, span) {
  const hist = new Float32Array(BINS * REGIONS * REGIONS);
  let sum = 0;
  for (let i = 0; i < gus.length; i++) {
    const gu = gus[i], gv = gvs[i], m = Math.hypot(gu, gv);
    if (m < 1e-6) continue;
    let t = Math.atan2(gv, gu); // -π..π; orientation is modulo π
    if (t < 0) t += Math.PI;
    const ru = Math.min(REGIONS - 1, Math.floor(((us[i] / span) + 0.5) * REGIONS));
    const rv = Math.min(REGIONS - 1, Math.floor(((vs[i] / span) + 0.5) * REGIONS));
    const base = (rv * REGIONS + ru) * BINS;
    const f = (t / Math.PI) * BINS - 0.5, b0 = Math.floor(f), w = f - b0; // soft binning
    hist[base + ((b0 + BINS) % BINS)] += m * (1 - w);
    hist[base + ((b0 + 1) % BINS)] += m * w;
    sum += m;
  }
  if (sum > 0) for (let k = 0; k < hist.length; k++) hist[k] /= sum;
  return { hist, energy: gus.length ? sum / gus.length : 0 };
}

/**
 * Texture of a loose piece. `img` is its Lab photo (blurred to the box picture's scale), `bodyPx` its body size,
 * `inside(x, y)` tells whether a photo point is well inside the piece.
 * @returns {{u:Float32Array, v:Float32Array, hist:Float32Array, energy:number} | null} u, v: the positions used
 *   (body units, piece frame), so the box picture can be measured at the same ones.
 */
export function pieceTexture(p, img, bodyPx, span, inside) {
  const cos = Math.cos(p.angle), sin = Math.sin(p.angle), h = STEP * bodyPx;
  const at = (su, sv) => [p.cx + (cos * su - sin * sv) * bodyPx, p.cy + (sin * su + cos * sv) * bodyPx];
  const us = [], vs = [], gus = [], gvs = [];
  for (let j = 0; j < GRID; j++) for (let i = 0; i < GRID; i++) {
    const su = -span / 2 + (span * i) / (GRID - 1), sv = -span / 2 + (span * j) / (GRID - 1);
    const [x, y] = at(su, sv);
    if (!inside(x, y)) continue;
    // Lightness differences along the piece's own axes.
    const gu = img.l.sample(x + cos * h, y + sin * h) - img.l.sample(x - cos * h, y - sin * h);
    const gv = img.l.sample(x - sin * h, y + cos * h) - img.l.sample(x + sin * h, y - cos * h);
    us.push(su); vs.push(sv); gus.push(gu); gvs.push(gv);
  }
  if (us.length < GRID * GRID * 0.3) return null;
  return { u: Float32Array.from(us), v: Float32Array.from(vs), span, ...describe(gus, gvs, us, vs, span) };
}

/**
 * The box picture's texture under a piece placed at (x, y) (box pixels, `cell` pixels per puzzle cell) turned by
 * `rot` (a function (q, u, v) -> box offsets), measured at the piece's positions along its turned axes.
 */
export function boxTexture(boxL, x, y, q, cell, tex, rot) {
  const h = STEP * cell;
  const [aux, auy] = rot(q, 1, 0), [avx, avy] = rot(q, 0, 1); // the piece's axes in the box picture
  const n = tex.u.length, gus = new Float32Array(n), gvs = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const [ox, oy] = rot(q, tex.u[i] * cell, tex.v[i] * cell);
    const px = x + ox, py = y + oy;
    gus[i] = boxL.sample(px + aux * h, py + auy * h) - boxL.sample(px - aux * h, py - auy * h);
    gvs[i] = boxL.sample(px + avx * h, py + avy * h) - boxL.sample(px - avx * h, py - avy * h);
  }
  return describe(gus, gvs, tex.u, tex.v, tex.span);
}

/**
 * How different two textures are, 0 (alike) .. about 2: the orientation histograms' L1 distance (0..2), weighted
 * by how much detail there is to compare, plus the difference in detail strength (log ratio, capped at 1).
 * `gain` scales the piece's lightness onto the box picture's (the colour model's lightness gain).
 */
export function textureDistance(piece, box, gain = 1) {
  const ep = piece.energy * gain, eb = box.energy;
  let l1 = 0;
  for (let k = 0; k < piece.hist.length; k++) l1 += Math.abs(piece.hist[k] - box.hist[k]);
  // Orientation only means something where there is detail: below a few lightness units per step it's noise.
  const detail = Math.min(1, Math.min(ep, eb) / 4);
  const strength = Math.min(1, Math.abs(Math.log((ep + 0.5) / (eb + 0.5))));
  return l1 * detail + strength;
}
