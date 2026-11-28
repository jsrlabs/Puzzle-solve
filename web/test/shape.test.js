import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LabImage } from '../src/engine/images.js';
import { segment } from '../src/engine/segmenter.js';
import { DEFAULT_PARAMS } from '../src/engine/solver.js';
import { fits, pieceSides, rotateSides } from '../src/engine/shape.js';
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
