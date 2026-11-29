// Sections scanned by helper workers (pool.js) must give the same pieces as scanning them in one place.
// Simulated in-process: the session goes through exportSession -> structuredClone -> importSession, as it does
// when posted to a worker.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cropTile, DEFAULT_PARAMS, ensureColorModel, exportSession, importSession, matchPieces, mergeTile, prepare, sampleTile, scan, scanTile, segmentCrop } from '../src/engine/solver.js';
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

test("a section's pieces matched in shares (helpers) match those matched in one go", () => {
  const cols = 10, rows = 8;
  const P = new SyntheticPuzzle(cols, rows, 40, 9, { varyKnobs: true });
  const box = P.boxImage(cols * 40);
  const placed = new Set();
  for (let c = 0; c < cols; c++) for (let r = 0; r < rows; r++) if (c === 0 || r === 0 || c === cols - 1 || r === rows - 1) placed.add(`${c},${r}`);
  const loose = []; for (let r = 1; r < rows - 1; r++) for (let c = 1; c < cols - 1; c++) loose.push(r * cols + c);
  const { image } = P.tablePhoto(placed, loose, { scale: 1.5 });
  const layout = { cols, rows, exact: true };
  const A = prepare(box, image, layout);
  const one = scan(A, { maxSections: 1, stopScore: Infinity });
  const B = prepare(box, image, layout);
  const helper = importSession(structuredClone(exportSession(B)));
  const tile = B.tiles[B.order[0]];
  const sampled = sampleTile(B, tile, B.first);
  ensureColorModel(B, sampled);
  const N = sampled.pieces.length, cut = [0, Math.round(N / 3), Math.round((2 * N) / 3), N];
  const answers = [matchPieces(B, sampled, cut[0], cut[1])];
  for (const [a, b] of [[cut[1], cut[2]], [cut[2], cut[3]]]) {
    const share = structuredClone({ ox: sampled.ox, oy: sampled.oy, pieces: sampled.pieces.slice(a, b), samples: sampled.samples.slice(a, b), fine: sampled.fine && sampled.fine.slice(a, b) });
    answers.push(matchPieces(helper, share));
  }
  mergeTile(B, { tile: tile.index, clumps: sampled.clumps, cutOff: sampled.cutOff, pieces: answers.flatMap((r) => r.pieces), puzzlePos: answers.flatMap((r) => r.puzzlePos) });
  const two = scan(B, { maxSections: 0, stopScore: Infinity });
  const key = (p) => `${p.id}: ${Math.round(p.center.x)},${Math.round(p.center.y)} -> ${p.placement ? `${p.placement.col},${p.placement.row},${p.placement.q},${p.placement.confidence.toFixed(4)}` : '-'}`;
  assert.ok(N >= 6, `pieces in the section: ${N}`);
  assert.deepEqual(two.pieces.map(key), one.pieces.map(key));
});
