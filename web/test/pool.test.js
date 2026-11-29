// Sections scanned by helper workers (pool.js) must give the same pieces as scanning them in one place.
// Simulated in-process: the session goes through exportSession -> structuredClone -> importSession, as it does
// when posted to a worker.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cropTile, DEFAULT_PARAMS, exportSession, importSession, mergeTile, prepare, scan, scanTile, segmentCrop } from '../src/engine/solver.js';
import { SyntheticPuzzle } from './synthetic.js';

test('sections scanned by helpers match sections scanned in one place', () => {
  const cols = 10, rows = 8;
  const P = new SyntheticPuzzle(cols, rows, 40, 5, { varyKnobs: true });
  const box = P.boxImage(cols * 40);
  const placed = new Set();
  for (let c = 0; c < cols; c++) for (let r = 0; r < rows; r++) if (c === 0 || r === 0 || c === cols - 1 || r === rows - 1) placed.add(`${c},${r}`);
  const loose = []; for (let r = 1; r < rows - 1; r++) for (let c = 1; c < cols - 1; c++) if ((r + c) % 2) loose.push(r * cols + c);
  const { image } = P.tablePhoto(placed, loose, { scale: 1.5 });
  const params = { ...DEFAULT_PARAMS, sectionPx: 400 }; // several sections
  const layout = { cols, rows, exact: true };

  const A = prepare(box, image, layout, () => {}, params);
  assert.ok(A.order.length >= 3, `sections: ${A.order.length}`);
  const one = scan(A, { stopScore: Infinity });

  const B = prepare(box, image, layout, () => {}, params);
  scan(B, { maxSections: 1, stopScore: Infinity }); // the first section, as the worker does before helping out
  const helper = importSession(structuredClone(exportSession(B)));
  const rest = B.order.filter((i) => !B.scanned.includes(i)).reverse(); // any order
  for (const i of rest) {
    const job = structuredClone(cropTile(image, B.tiles[i]));
    const part = structuredClone(scanTile(helper, B.tiles[i], segmentCrop(job, helper.params, helper.given)));
    mergeTile(B, part);
  }
  const two = scan(B, { stopScore: Infinity }); // nothing left: just the result
  const key = (p) => `${Math.round(p.center.x)},${Math.round(p.center.y)} -> ${p.placement ? `${p.placement.col},${p.placement.row},${p.placement.q},${p.placement.confidence.toFixed(4)}` : '-'}`;
  assert.equal(two.pieces.length, one.pieces.length);
  assert.deepEqual(two.pieces.map(key).sort(), one.pieces.map(key).sort());
});
