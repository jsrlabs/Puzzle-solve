// Shape-matching benchmark: a synthetic puzzle whose top rows are plain sky, with the border assembled and the
// sky row (row 1) loose. The row is filled left to right; before each step the next slot knows the border side
// and the side of the piece placed before it. Is the right piece offered for that slot?  (npm run bench:shape)
import { SyntheticPuzzle } from './synthetic.js';
import { prepare, scan, DEFAULT_PARAMS } from '../src/engine/solver.js';
import { nextPlacement, cellKey } from '../src/engine/planner.js';
import { asIntrusion, complement } from '../src/engine/shape.js';
const cols = 14, rows = 10;
const P = new SyntheticPuzzle(cols, rows, 40, 11, { plainRows: 3, varyKnobs: true });
const box = P.boxImage(cols * 40);
const placed0 = new Set();
for (let c = 0; c < cols; c++) for (let r = 0; r < rows; r++) if (c === 0 || r === 0 || c === cols - 1 || r === rows - 1) placed0.add(`${c},${r}`);
const loose = []; for (let c = 1; c < cols - 1; c++) loose.push(1 * cols + c);
const { image, truths } = P.tablePhoto(placed0, loose, { scale: 1.5 });
const truthOf = (p) => truths.reduce((x, y) => (Math.hypot(x.center.x - p.center.x, x.center.y - p.center.y) <= Math.hypot(y.center.x - p.center.x, y.center.y - p.center.y) ? x : y));
for (const [label, opts] of [['picture only', { useShape: false }], ['knob/hole/flat', { useShape: true, outlineWeight: 0 }], ['with outlines', { useShape: true, ...JSON.parse(process.env.BENCH_PARAMS ?? '{}') }]]) {
  let right = 0, steps = 0, prevOutline = null;
  for (let i = 1; i < cols - 1; i++) {
    const S = prepare(box, image, { cols, rows, exact: true }, () => {}, { ...DEFAULT_PARAMS, ...opts });
    const placed = new Set([...S.boardInfo.placed]);
    for (let c = 1; c < i; c++) placed.add(`${c},1`);
    if (S.slots) {
      for (let c = 1; c < i; c++) S.slots.delete(`${c},1`);
      const need = S.slots.get(`${i},1`) ?? [null, null, null, null];
      // Left side: against the right side of the piece just placed (as the app would know it: read from the
      // photo, turned the way it was placed).
      need[3] = complement(P.sides(i - 1, 1)[1]);
      if (prevOutline) { need.profiles ??= [null, null, null, null]; need.profiles[3] = asIntrusion(prevOutline); }
      S.slots.set(`${i},1`, need);
    }
    const a = scan(S, { stopScore: Infinity });
    // Remember the outline of the piece that really goes here, for the next slot.
    const here = a.pieces.find((p) => { const t = truthOf(p); return t.col === i && t.row === 1; });
    if (here?.profiles) {
      const t = truthOf(here);
      const q = (((Math.round((here.angle - t.rotation) / (Math.PI / 2)) % 4) + 4) % 4);
      prevOutline = here.profiles[(1 - q + 4) % 4]; // its right side in the puzzle frame
    } else prevOutline = null;
    // Exclude pieces already placed (their truth is a row-1 cell left of i).
    const excluded = new Set(a.pieces.filter((p) => { const t = truthOf(p); return t.row === 1 && t.col < i; }).map((p) => p.id));
    // What does the app suggest for the slot right after the last placed piece?
    const cand = a.pieces.filter((p) => !excluded.has(p.id) && p.placement && p.placement.col === i && p.placement.row === 1)
      .sort((x, y) => y.placement.confidence - x.placement.confidence)[0];
    steps++;
    const t = cand && truthOf(cand);
    const ok = t && t.col === i && t.row === 1;
    if (ok) right++;
  }
  console.log(`${label.padEnd(15)}: right piece offered for the next slot along the row in ${right}/${steps} steps`);
}
