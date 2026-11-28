import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LabImage } from '../src/engine/images.js';
import { segment } from '../src/engine/segmenter.js';
import { DEFAULT_PARAMS } from '../src/engine/solver.js';
import { fits, pieceSides, rotateSides, slotShapes } from '../src/engine/shape.js';
import { SyntheticPuzzle } from './synthetic.js';

test('reads knobs, holes and flat sides of loose pieces (synthetic puzzle)', () => {
  const puzzle = new SyntheticPuzzle(12, 9, 40, 7);
  puzzle.boxImage(600);
  const { image, truths } = puzzle.piecesPhoto(60, { scale: 1.8 });
  const seg = segment(LabImage.from(image), DEFAULT_PARAMS);
  let exact = 0, sidesRight = 0, rotationRight = 0, wrong = 0;
  for (const p of seg.pieces) {
    const t = truths.reduce((a, b) => (Math.hypot(a.center.x - p.cx, a.center.y - p.cy) <= Math.hypot(b.center.x - p.cx, b.center.y - p.cy) ? a : b));
    const truth = puzzle.sides(t.col, t.row);
    const { sides } = pieceSides(p);
    // The quarter turn that takes the piece's own frame to the puzzle's (from the true rotation).
    const q = (((Math.round((p.angle - t.rotation) / (Math.PI / 2)) % 4) + 4) % 4);
    const inPuzzle = rotateSides(sides, q);
    const ok = inPuzzle.filter((s, k) => s === truth[k]).length;
    sidesRight += ok;
    wrong += inPuzzle.filter((s, k) => s && s !== truth[k]).length;
    if (ok === 4) exact++;
    // Is the true rotation the only one under which the read shape fits the true one?
    const fitting = [0, 1, 2, 3].filter((r) => fits(rotateSides(sides, r), truth));
    if (fitting.length === 1 && fitting[0] === q) rotationRight++;
  }
  const n = seg.pieces.length;
  console.log(`[shape] pieces=${n} all 4 sides right=${exact} sides right=${sidesRight}/${4 * n} wrong (not just unsure)=${wrong} rotation pinned down by shape=${rotationRight}`);
  assert.ok(wrong <= 0.02 * 4 * n, `confidently wrong sides: ${wrong}`);
  assert.ok(sidesRight >= 0.9 * 4 * n, `side accuracy ${sidesRight}/${4 * n}`);
  assert.ok(exact >= 0.75 * n, `pieces fully right ${exact}/${n}`);
});

test('reads the shape each open slot next to the assembled pieces needs (synthetic board)', () => {
  const puzzle = new SyntheticPuzzle(12, 9, 40, 5);
  // An assembled border plus a few pieces inside it.
  const placed = new Set();
  for (let c = 0; c < 12; c++) for (let r = 0; r < 9; r++) if (c === 0 || r === 0 || c === 11 || r === 8 || (r === 1 && c < 4)) placed.add(`${c},${r}`);
  const { image, H } = puzzle.boardPhoto(placed);
  const slots = slotShapes({ photo: image, H, placed, grid: { cols: 12, rows: 9 }, background: { l: 8, a: 0, b: -2 }, threshold: 10 });
  let right = 0, unsure = 0, wrong = 0;
  for (const [k, need] of slots) {
    const [c, r] = k.split(',').map(Number);
    const truth = puzzle.sides(c, r);
    need.forEach((s, side) => {
      if (!s) return;
      const [dc, dr] = [[0, -1], [1, 0], [0, 1], [-1, 0]][side];
      if (!placed.has(`${c + dc},${r + dr}`)) return; // only sides facing a placed piece are read from the photo
      if (s === truth[side]) right++; else wrong++;
    });
    need.forEach((s, side) => {
      const [dc, dr] = [[0, -1], [1, 0], [0, 1], [-1, 0]][side];
      if (!s && placed.has(`${c + dc},${r + dr}`)) unsure++;
    });
  }
  console.log(`[slots] open slots=${slots.size} sides read right=${right} wrong=${wrong} unsure=${unsure}`);
  assert.equal(wrong, 0);
  assert.ok(right >= 0.9 * (right + unsure), `read ${right} of ${right + unsure}`);
});
