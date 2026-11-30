// Entry point of the solver: box picture + photo of the table (loose pieces, maybe the partly built puzzle)
// -> where each loose piece goes, which cells are already placed. Pure JavaScript; runs in a Web Worker or Node.

import { detectBoard, fromBox, gridFromBoard, IDENTITY_AFFINE, onBoard, refineBoxAlignment, toBox } from './board.js';
import { applyH, warpQuad } from './geometry.js';
import { LabImage, median, Plane } from './images.js';
import { PieceLocator } from './locator.js';
import { nextPlacement } from './planner.js';
import { pieceTexture } from './texture.js';
import { checkPlacement, fits, outlineDistance, pieceProfiles, pieceSides, rotateSides, slotShapes, wantedOutline } from './shape.js';
import { detectPictureQuad } from './quad.js';
import { inMask, segment } from './segmenter.js';

export const DEFAULT_PARAMS = Object.freeze({
  overviewMaxDim: 2400, // reduced copy of the photo used to find the board and plan the sections
  reuseBoardOutline: true, // the final board alignment starts from the outline the layout measurement picked
  sectionPx: 1600, // the full-resolution photo is scanned in sections about this size
  stopScore: 0.25, // stop scanning sections once a piece to place next scores this well
  plainTexture: 9, // pieces with less colour variation than this count as plain (sky, water...)
  useShape: true, // also match pieces to open slots by their knobs and holes (see shape.js)
  shapeKeep: 6, // open slots looked at in detail per piece
  shapeSlack: 1.3, // for plain pieces, a slot can be this much worse than the best spot anywhere and still count
  shapeSlackDetailed: 1.05, // ... for pieces with detail, whose picture is the stronger evidence (issues #5-#9)
  outlineWeight: 1000, // weight of side-outline mismatch against picture error when matching to open slots
  outlineShift: 1, // side outlines may be shifted along the side by up to this many steps (0.025 piece widths)
  outlineShiftCost: 0, // ... each costing this much per (piece width)² of shift
  fitGrid: true, // correct the board's grid to the placed pieces' straight edges before reading open slots
  unclearAreaMin: 0.8, // a piece with 2+ unreadable sides whose outline area (in body²) is outside these
  unclearAreaMax: 1.3, // ... limits isn't suggested: probably two touching pieces or part of one (median ~1.07)
  pairArea: 1.6, // any outline bigger than this (body²) isn't suggested: real pieces measured up to ~1.46
  checkShift: 8, // the yes/no shape check of every placement is more forgiving: the board's grid can be off
  outlineFitLevel: 0.006, // side-outline mismatch below this counts as evidence for a fit, above as against
  shapeMismatchFactor: 0.3, // confidence is multiplied by this when a piece's sides contradict the puzzle's edge
  slotMismatchFactor: 0.7, // ... and by this when they contradict an open slot's neighbours (grid may be off)
  shapeFitBonus: 1.2, // ... and by this when it follows the outlines of the placed neighbours closely
  refineAlignment: false, // polish the box/board alignment as a full perspective transform (no gain measured on real photos)
  refineCellPx: 32, // box picture resolution (pixels per cell) used for that
  boxMaxDim: 4096,
  cellPx: 16, // pixels per puzzle cell in the internal box picture
  sampleGrid: 12, // samples per side taken from each piece body
  sampleSpan: 0.8, // fraction of the body that is sampled (avoids cut edges)
  prefilterFraction: 0.1, // fraction of positions kept by the mean-color prefilter
  minBackgroundDistance: 6,
  minPieceAreaFraction: 0.0002,
  minPieceAreaRatio: 0.35,
  maxPieceAreaRatio: 2.0,
  lightnessWeight: 0.7,
  // Second, high-detail look at the best candidates of the coarse search (0 disables it).
  fineCellPx: 48,
  fineSampleGrid: 20,
  fineCandidates: 25,
  textureWeight: 0.5, // second look: colour error x (1 + this x texture distance); 0 turns the texture check off
});

export const DIRECTIONS = {
  LEFT: { dc: -1, dr: 0 },
  RIGHT: { dc: 1, dr: 0 },
  ABOVE: { dc: 0, dr: -1 },
  BELOW: { dc: 0, dr: 1 },
};

/**
 * Guess the column/row layout from the advertised piece count and the picture's aspect ratio (width/height).
 * E.g. 1000 pieces at 1.6 -> 40 x 25.
 */
export function gridFromPieceCount(count, aspect) {
  let best = { cols: 1, rows: count }, bestErr = Infinity;
  const approx = Math.sqrt(count * aspect);
  for (let cols = Math.max(1, Math.floor(approx * 0.6)); cols <= Math.round(approx * 1.6) + 1; cols++) {
    const rows = Math.max(1, Math.round(count / cols));
    const err = (Math.abs(cols * rows - count) / count) * 4 + Math.abs(Math.log(cols / rows / aspect));
    if (err < bestErr) { bestErr = err; best = { cols, rows }; }
  }
  return best;
}

/**
 * Analyses the whole photo at once (all sections). See prepare() and scan() for the incremental version the
 * app uses.
 * @param {import('./images.js').RgbaImage} box the box picture, cropped to just the puzzle image
 * @param {import('./images.js').RgbaImage} photo the table: loose pieces on a plain mat, and maybe the partly
 *   assembled puzzle (detected, and its cells reported as placed)
 * @param {{cols:number, rows:number, pieceCount?:number, exact?:boolean}} layout the grid; unless `exact`,
 *   it may be corrected from the size of the assembled puzzle in the photo (using pieceCount).
 * @param {(fraction:number, message:string) => void} [progress]
 */
export function analyze(box, photo, layout, progress = () => {}, params = DEFAULT_PARAMS) {
  const session = prepare(box, photo, layout, (f, m) => progress(f * 0.4, m), params);
  return scan(session, { stopScore: Infinity }, (f, m) => progress(0.4 + f * 0.6, m));
}

/**
 * Step 1: a quick look at a reduced copy of the whole photo: background, roughly where loose pieces are, the
 * assembled puzzle and the layout. Also splits the full-resolution photo into overlapping sections (busiest
 * first) for scan(). Returns a session object.
 */
export function prepare(box, photo, layout, progress = () => {}, params = DEFAULT_PARAMS) {
  const originalBox = box;
  const cell = params.cellPx;
  let grid = { cols: layout.cols, rows: layout.rows };
  const warnings = [];

  progress(0.05, 'Looking at the whole photo');
  const ov = photo.downscaleToMax(params.overviewMaxDim);
  const toFull = photo.width / ov.width; // full-resolution pixels per overview pixel
  const ovLab = LabImage.from(ov);
  const ovSeg = segment(ovLab, params);
  const background = ovSeg.background;

  // Sections of the full-resolution photo. Each piece belongs to the section whose core holds its center; a
  // section extends past its core by more than a piece's reach, so every piece lies whole inside its section.
  const ovBody = ovSeg.pieces.length ? median(ovSeg.pieces.map((p) => p.bodySize)) : Math.min(ov.width, ov.height) / 20;
  const margin = Math.ceil(1.4 * ovBody * toFull);
  const nx = Math.max(1, Math.ceil(photo.width / params.sectionPx)), ny = Math.max(1, Math.ceil(photo.height / params.sectionPx));
  const tiles = [];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const core = { x0: Math.round((i * photo.width) / nx), y0: Math.round((j * photo.height) / ny), x1: Math.round(((i + 1) * photo.width) / nx), y1: Math.round(((j + 1) * photo.height) / ny) };
    const rect = { x: Math.max(0, core.x0 - margin), y: Math.max(0, core.y0 - margin) };
    rect.w = Math.min(photo.width, core.x1 + margin) - rect.x;
    rect.h = Math.min(photo.height, core.y1 + margin) - rect.y;
    tiles.push({ index: tiles.length, core, rect, estimate: 0 });
  }
  for (const p of ovSeg.pieces) {
    const x = p.cx * toFull, y = p.cy * toFull;
    const t = tiles.find((t) => x >= t.core.x0 && x < t.core.x1 && y >= t.core.y0 && y < t.core.y1);
    if (t) t.estimate++;
  }
  const order = tiles.filter((t) => t.estimate > 0).sort((a, b) => b.estimate - a.estimate).map((t) => t.index);

  // Piece size at full resolution, from the busiest section (more precise than the overview).
  progress(0.25, 'Measuring pieces');
  let first = null, bodyFull = ovBody * toFull;
  // Sections reuse the whole photo's background and cutoff, scaled piece size and area.
  const given = { background, threshold: ovSeg.threshold, typicalArea: ovSeg.typicalArea * toFull * toFull };
  if (order.length) {
    first = segmentTile(photo, tiles[order[0]], params, given);
    if (first.seg.pieces.length) bodyFull = median(first.seg.pieces.map((p) => p.bodySize));
  }
  given.body = bodyFull;
  const bodyOv = bodyFull / toFull;

  progress(0.4, 'Looking for the assembled puzzle');
  const blurOv = Math.max(0, Math.round((1.5 * bodyOv) / cell));
  const boardPhoto = ovLab.boxBlur(blurOv + 1);
  const found = detectPictureQuad(ov);
  const boxLabFor = (g) => LabImage.from(box.downscaleToMax(Math.max(g.cols, g.rows) * cell * 2)).resize(g.cols * cell, g.rows * cell).boxBlur(1);
  const boardFor = (g, qs, lab, refine) => detectBoard({
    // A little extra blur makes the board alignment tolerant of the box art differing slightly.
    photo: ov, photoLab: boardPhoto, boxLab: lab.boxBlur(1), grid: g, cell, quads: qs, background, refine,
  });
  let boxLab = boxLabFor(grid);
  let quads = found ? found.candidates.map((c) => c.quad) : [];
  if (found && !layout.exact) {
    // The board's size in piece widths tells the real layout (e.g. 38 x 27 rather than 37 x 27 for "1000").
    // Measured on the outline found from edges, before corner fine-tuning (which adapts to the layout it is given).
    const firstBoard = boardFor(grid, quads, boxLab, false);
    // The final alignment below only needs to look at the outline this one picked (its rotation is re-checked).
    if (firstBoard && params.reuseBoardOutline) quads = [firstBoard.edgeQuad];
    const g = gridFromBoard(firstBoard ? firstBoard.edgeQuad : found.quad, bodyOv, layout.pieceCount || grid.cols * grid.rows);
    const boxAspect = box.width / box.height;
    if (g && (g.cols !== grid.cols || g.rows !== grid.rows) && Math.abs(Math.log(g.cols / g.rows / boxAspect)) < 0.12) {
      progress(0.6, 'Measuring the assembled puzzle');
      grid = g;
      boxLab = boxLabFor(g);
    }
  }
  const board = found ? boardFor(grid, quads, boxLab, true) : null;

  // Polish the alignment of the box picture with the assembled puzzle as a full perspective transform, then
  // re-draw the box picture so every puzzle cell sits on an exact grid: everything after this (matching,
  // drawing) then uses the polished alignment with no further bookkeeping.
  let boxAlignScore = null, boxQuad = null; // puzzle corners in the (original) straightened box picture
  if (board && params.refineAlignment) {
    progress(0.75, 'Lining up the box picture with your puzzle');
    const A = board.affine ?? IDENTITY_AFFINE;
    const refBox = box.downscaleToMax(Math.max(grid.cols, grid.rows) * params.refineCellPx);
    const k = refBox.width / box.width, sxw = box.width / (grid.cols * cell), syw = box.height / (grid.rows * cell);
    // Puzzle cell (u, v) -> straightened box pixels, from the coarse alignment.
    const coarse = (u, v) => ({ x: (A.sx * u * cell + A.tx) * sxw, y: (A.sy * v * cell + A.ty) * syw });
    const quad0 = [[0, 0], [grid.cols, 0], [grid.cols, grid.rows], [0, grid.rows]].map(([u, v]) => { const q = coarse(u, v); return { x: q.x * k, y: q.y * k }; });
    const pitchOv = Math.hypot(applyH(board.H, cell, 0).x - applyH(board.H, 0, 0).x, applyH(board.H, cell, 0).y - applyH(board.H, 0, 0).y);
    const { quad, score } = refineBoxAlignment({
      photoLab: ovLab, toPhoto: (u, v) => applyH(board.H, u * cell, v * cell), pitch: pitchOv,
      placed: board.placed, grid, boxLab: LabImage.from(refBox), quad0, boxCell: quad0[1].x / grid.cols - quad0[0].x / grid.cols,
    });
    boxAlignScore = score;
    boxQuad = quad.map((p) => ({ x: p.x / k, y: p.y / k }));
    // Re-draw the box picture with the puzzle's corners at its corners (cells on an exact grid).
    box = warpQuad(box, boxQuad, params.boxMaxDim);
    boxLab = boxLabFor(grid);
    board.affine = IDENTITY_AFFINE;
  }

  progress(0.85, 'Indexing box picture');
  const locator = new PieceLocator(boxLab, params);
  if (params.fineCellPx) {
    const f = params.fineCellPx;
    locator.setFine(LabImage.from(box.downscaleToMax(Math.max(grid.cols, grid.rows) * f * 2)).resize(grid.cols * f, grid.rows * f).boxBlur(1), f);
  }
  const workW = grid.cols * cell, workH = grid.rows * cell;
  const affine = board?.affine ?? IDENTITY_AFFINE;
  const sx = box.width / workW, sy = box.height / workH;
  const boxCells = { x0: affine.tx * sx, y0: affine.ty * sy, cw: cell * affine.sx * sx, ch: cell * affine.sy * sy };
  const toPhoto = board && ((x, y) => { const q = applyH(board.H, x, y); return { x: q.x * toFull, y: q.y * toFull }; });
  let boardInfo = null;
  if (board) {
    const c = toPhoto(workW / 2, workH / 2), t = toPhoto(workW / 2, workH / 2 - cell);
    const len = Math.hypot(t.x - c.x, t.y - c.y) || 1;
    boardInfo = {
      quad: board.quad.map((q) => ({ x: q.x * toFull, y: q.y * toFull })),
      H: scaleH(board.H, toFull, cell), // puzzle cell units (col, row) -> photo pixels
      placed: [...board.placed],
      up: { x: (t.x - c.x) / len, y: (t.y - c.y) / len }, // which way the top of the puzzle faces in the photo
    };
  }
  // Open slots next to the assembled puzzle and the side shapes they need (for plain pieces, whose picture
  // alone can't tell them apart).
  const slots = boardInfo && params.useShape
    ? slotShapes({ photo, H: boardInfo.H, placed: new Set(boardInfo.placed), grid, background, threshold: ovSeg.threshold, fitGrid: params.fitGrid })
    : null;
  progress(1, 'Ready');
  return {
    slots,
    params, box, originalBox, boxAlignScore, boxQuad, photo, grid, cell, board, boardInfo, boxLab, locator, affine, boxCells, toPhoto, toFull, bodyFull,
    color: board ? board.color : null, tiles, order, first, given, scanned: [], pieces: [], puzzlePos: [], warnings,
    clumps: 0, cutOff: 0,
  };
}

/** Segments one section of the full-resolution photo (pieces in section coordinates). */
function segmentTile(photo, tile, params, given) {
  return segmentCrop(cropTile(photo, tile), params, given);
}

/** One section of the photo, cut out (with which of its sides are the photo's edges), e.g. to hand to a helper. */
export function cropTile(photo, tile) {
  const { x, y, w, h } = tile.rect;
  const edges = { left: x === 0, top: y === 0, right: x + w >= photo.width, bottom: y + h >= photo.height };
  return { img: photo.crop(x, y, w, h), edges };
}

/** Segments a section cut out by cropTile(): its Lab image and pieces (section coordinates). */
export function segmentCrop({ img, edges }, params, given) {
  const lab = LabImage.from(img);
  return { lab, seg: segment(lab, params, null, edges, given) };
}

// ───────────── Sharing a prepared session with helper workers (worker.js, pool.js) ─────────────

const planes = (lab) => ({ w: lab.width, h: lab.height, l: lab.l.data, a: lab.a.data, b: lab.b.data });
const fromPlanes = (p) => new LabImage(new Plane(p.w, p.h, p.l), new Plane(p.w, p.h, p.a), new Plane(p.w, p.h, p.b));

/**
 * What a helper needs to run scanTile() on sections of this session, as plain data (structured-clonable):
 * no photo (helpers get their sections cut out), no functions or class instances.
 */
export function exportSession(S) {
  return {
    params: { ...S.params }, grid: S.grid, cell: S.cell, toFull: S.toFull, bodyFull: S.bodyFull, given: S.given,
    affine: S.affine, boxCells: S.boxCells, color: S.color,
    board: S.board && { H: S.board.H, Hinv: S.board.Hinv, placed: [...S.board.placed] },
    boxLab: planes(S.boxLab),
    fine: S.locator.fine ? { box: planes(S.locator.fine.box), cell: S.locator.fine.cell } : null,
    // Slot needs are arrays with extra properties, which structured cloning would drop.
    slots: S.slots && {
      entries: [...S.slots.entries()].map(([k, need]) => [k, { sides: [...need], profiles: need.profiles, offset: need.offset }]),
      gridShift: S.slots.gridShift,
    },
  };
}

/** Rebuilds a session from exportSession()'s data (in a helper), enough for scanTile(). */
export function importSession(x) {
  const boxLab = fromPlanes(x.boxLab);
  const locator = new PieceLocator(boxLab, x.params);
  if (x.fine) locator.setFine(fromPlanes(x.fine.box), x.fine.cell);
  const board = x.board && { ...x.board, placed: new Set(x.board.placed) };
  const toPhoto = board && ((px, py) => { const q = applyH(board.H, px, py); return { x: q.x * x.toFull, y: q.y * x.toFull }; });
  let slots = null;
  if (x.slots) {
    slots = new Map(x.slots.entries.map(([k, n]) => {
      const need = [...n.sides];
      if (n.profiles) need.profiles = n.profiles;
      if (n.offset) need.offset = n.offset;
      return [k, need];
    }));
    slots.gridShift = x.slots.gridShift;
  }
  return { ...x, boxLab, locator, board, toPhoto, slots };
}

/**
 * Step 2: scans sections (busiest first) at full resolution, matching their loose pieces, until a piece that
 * can be placed next scores at least `stopScore` (or all sections are done). Call again to look further.
 * @param {{placed?: string[], excluded?: number[], stopScore?: number, maxSections?: number}} options cells
 *   already on the user's board and pieces already used or skipped (so they don't count as a find); at most
 *   `maxSections` sections are scanned in this call
 * @returns the analysis so far: { grid, pieces, suggestions, warnings, board, boxCells, scan }
 */
export function scan(session, options = {}, progress = () => {}) {
  const S = session, { params, grid, cell } = S;
  const stopScore = options.stopScore ?? params.stopScore;
  const placed = new Set([...(S.boardInfo?.placed ?? []), ...(options.placed ?? [])]);
  const excluded = new Set(options.excluded ?? []);
  const todo = S.order.filter((i) => !S.scanned.includes(i)).slice(0, options.maxSections ?? Infinity);
  for (let k = 0; k < todo.length; k++) {
    const tile = S.tiles[todo[k]];
    const base = k / todo.length, span = 1 / todo.length;
    progress(base, `Looking at part ${S.scanned.length + 1} of ${S.order.length} of your photo`);
    // The busiest section was already segmented by prepare() to measure the pieces.
    const reuse = S.first && S.order[0] === tile.index;
    const tileSeg = reuse ? S.first : segmentTile(S.photo, tile, params, S.given);
    if (reuse) S.first = null; // free its memory
    const label = `Matching pieces in part ${S.scanned.length + 1} of ${S.order.length}`;
    mergeTile(S, scanTile(S, tile, tileSeg, (f) => progress(base + span * f, label)));
    const analysis = result(S);
    const next = nextPlacement({ grid, pieces: analysis.pieces, placed, excluded });
    if (next && next.score >= stopScore) return analysis;
  }
  progress(1, 'Done');
  return result(S);
}

/**
 * Finds and matches the loose pieces of one section (`tileSeg`: its Lab image and segmentation). Reads the
 * session but doesn't change it, except for fitting the colour model if there is none yet (first section, no
 * assembled puzzle), so sections can be processed in parallel once that's done (see pool.js).
 * @returns {{tile:number, pieces:object[], puzzlePos:object[], clumps:number, cutOff:number}} for mergeTile()
 */
export function scanTile(S, tile, tileSeg, progress = () => {}) {
  const sampled = sampleTile(S, tile, tileSeg);
  ensureColorModel(S, sampled);
  return { tile: tile.index, clumps: sampled.clumps, cutOff: sampled.cutOff, ...matchPieces(S, sampled, 0, sampled.pieces.length, progress) };
}

/** Samples the loose pieces of one section (colours for matching; the pieces' outlines for their shape). */
export function sampleTile(S, tile, tileSeg) {
  const { params, cell } = S;
  const { lab, seg } = tileSeg;
  const ox = tile.rect.x, oy = tile.rect.y;
  // Pieces of this section: center in its core, not part of the assembled puzzle.
  const pieces = seg.pieces.filter((p) => {
    const x = p.cx + ox, y = p.cy + oy;
    if (x < tile.core.x0 || x >= tile.core.x1 || y < tile.core.y0 || y >= tile.core.y1) return false;
    if (!S.board) return true;
    let inside = 0, total = 0;
    for (let yy = 0; yy < p.bboxH; yy += 3) for (let xx = 0; xx < p.bboxW; xx += 3) {
      if (!p.mask[yy * p.bboxW + xx]) continue;
      total++;
      if (onBoard(S.board, cell, (xx + p.bboxX + ox) / S.toFull, (yy + p.bboxY + oy) / S.toFull)) inside++;
    }
    return inside < total * 0.3;
  });
  const body = S.bodyFull;
  const blurR = Math.max(0, Math.round((1.5 * body) / cell));
  const blurred = blurR > 0 ? lab.boxBlur(blurR) : lab;
  const samples = pieces.map((p) => samplePiece(p, blurred, body, params));
  let fine = null;
  if (params.fineCellPx) {
    const sharp = lab.boxBlur(Math.max(1, Math.round((1.5 * body) / params.fineCellPx)));
    fine = pieces.map((p) => samplePiece(p, sharp, body, { ...params, sampleGrid: params.fineSampleGrid }));
    // The piece's pattern, for the texture comparison in the second look (locator.js, texture.js).
    if (params.textureWeight) {
      const er = Math.max(2, body * 0.04);
      pieces.forEach((p, i) => {
        const inside = (x, y) => inMask(p, x, y) && inMask(p, x + er, y) && inMask(p, x - er, y) && inMask(p, x, y + er) && inMask(p, x, y - er);
        fine[i].tex = pieceTexture(p, sharp, body, params.sampleSpan, inside);
      });
    }
  }
  return { tile: tile.index, ox, oy, pieces, samples, fine, clumps: seg.clumps, cutOff: seg.cutOff };
}

/** Without an assembled puzzle to calibrate on, estimates the colour correction from a sampled section. */
export function ensureColorModel(S, sampled) {
  if (S.color) return;
  const { samples } = sampled;
  S.color = initialColorModel(samples, S.boxLab);
  const trial = samples.map((sm) => S.locator.locate(sm, S.color));
  S.color = fitColorModel(samples, trial, S.locator) ?? S.color;
}

/**
 * Matches pieces [from, to) of a sampled section (sampleTile) against the box picture and the open slots.
 * Reads the session only, so helpers can share out the pieces of one section (pool.js).
 * @returns {{pieces:object[], puzzlePos:object[]}}
 */
export function matchPieces(S, sampled, from = 0, to = sampled.pieces.length, progress = () => {}) {
  const { params, grid } = S;
  const { ox, oy, samples, fine } = sampled;
  const out = { pieces: [], puzzlePos: [] };
  sampled.pieces.slice(from, to).forEach((p, j) => {
    const i = from + j;
    if (j % 4 === 0) progress(j / (to - from));
    let m = S.locator.locate(samples[i], S.color, fine && fine[i]);
    const shape = params.useShape ? { sides: pieceSides(p).sides, profiles: pieceProfiles(p).profiles } : null;
    // Two or more sides that can't be read usually mean the outline isn't one whole piece (two pieces touching,
    // or part of one): don't place it by shape, whose evidence would then come from half the sides.
    const unreadSides = shape ? shape.sides.filter((x) => x == null).length : 0;
    const plain = textureOf(fine ? fine[i] : samples[i]) < params.plainTexture;
    const bySlot = shape && S.slots && m && unreadSides < 2 ? matchSlots(S, shape, samples[i], fine && fine[i], m, plain) : null;
    if (bySlot) m = bySlot;
    const d = describePiece(S, p, m, -1, ox, oy); // id given when merged
    if (shape) { d.sides = shape.sides; d.profiles = shape.profiles; }
    d.angle = p.angle;
    if (bySlot && d.placement) d.placement.byShape = true;
    // Not suggested at all: three or more unreadable sides (e.g. part of the assembled border, issue #11), an
    // outline as big as two pieces whatever its sides say (issue #5), or two unreadable sides and an odd size.
    const rel = polygonArea(d.outline) / d.bodySize ** 2;
    if (unreadSides >= 3 || rel > params.pairArea) d.unclearOutline = true;
    else if (unreadSides >= 2 && (rel > params.unclearAreaMax || rel < params.unclearAreaMin)) d.unclearOutline = true;
    // Check every placement against the piece's shape: flat sides belong on the puzzle's edge, and an open
    // slot's neighbours say which knobs/holes and outlines fit.
    if (shape && d.placement) {
      const pl = d.placement;
      const check = checkPlacement(shape, pl.col, pl.row, pl.q, grid, S.slots?.get(`${pl.col},${pl.row}`), params.outlineFitLevel, params.checkShift);
      pl.shapeCheck = check.verdict;
      if (check.reasons.length) pl.shapeReasons = check.reasons;
      // A warning on the card: the puzzle's edge disagrees, or the open slot's neighbours disagree on both the
      // knobs/holes and the outline (two independent readings, issue #10).
      const strong = check.edgeConflict || (check.knobConflict && check.outlineConflict);
      if (strong) pl.shapeWarning = check.edgeConflict ? check.reasons.find((r) => r.includes('edge')) : check.reasons[0];
      if (check.edgeConflict) pl.edgeConflict = true;
      if (check.worst !== null) pl.outlineMismatch = check.worst;
      if (strong) pl.confidence *= params.shapeMismatchFactor;
      else if (check.slotConflict) pl.confidence *= params.slotMismatchFactor;
      // Flat sides on the edge fit many edge cells; only neighbours' outlines followed closely earn a bonus.
      else if (check.outlineFits) pl.confidence = Math.min(1, pl.confidence * params.shapeFitBonus);
      pl.rawConfidence = pl.confidence;
    }
    // How much picture detail the piece has (sharpest samples available). Plain pieces
    // (sky, water) look alike in many places, so matching can't place them reliably.
    d.texture = textureOf(fine ? fine[i] : samples[i]);
    d.plain = d.texture < params.plainTexture;
    out.pieces.push(d);
    out.puzzlePos.push(m && fromBox(S.affine, m.x, m.y));
  });
  return out;
}

/** Adds a section's pieces (from scanTile) to the session, numbering them. */
export function mergeTile(S, part) {
  for (let i = 0; i < part.pieces.length; i++) {
    part.pieces[i].id = S.pieces.length;
    S.pieces.push(part.pieces[i]);
    S.puzzlePos.push(part.puzzlePos[i]);
  }
  S.clumps += part.clumps;
  S.cutOff += part.cutOff;
  S.scanned.push(part.tile);
}

/**
 * Where a piece fits among the open slots next to the assembled puzzle, using its shape and its picture.
 * Only slots (and rotations) its knobs and holes fit are considered; among those the best picture match wins.
 * Returns a match (like the locator's) when that's clearly better than the whole-picture search: a distinct
 * winner among the slots, with a picture match nearly as good as the best anywhere. Otherwise null.
 */
function matchSlots(S, shape, samples, fineSamples, global, plain = true) {
  const { cell, affine, params } = S;
  const { sides, profiles } = shape;
  const spots = [];
  for (const [key, need] of S.slots) {
    const [c, r] = key.split(',').map(Number);
    const qs = [0, 1, 2, 3].filter((q) => fits(rotateSides(sides, q), need));
    if (qs.length === 0) continue;
    // Outline mismatch on the slot's known sides, per rotation (Infinity rules a rotation out).
    const outline = [0, 1, 2, 3].map((q) => {
      if (!qs.includes(q)) return Infinity;
      let sum = 0;
      for (let k = 0; k < 4; k++) {
        const intr = need.profiles?.[k];
        const prof = profiles[(k - q + 4) % 4];
        if (!intr || !prof) continue;
        const d = outlineDistance(prof, wantedOutline(intr), params.outlineShift, params.outlineShiftCost);
        // Each known side counts for the fit when it matches better than a plausible-fit level, and against
        // when worse: two well-matching sides are stronger evidence than one.
        if (d !== null) sum += d - params.outlineFitLevel;
      }
      return sum;
    });
    const b = toBox(affine, (c + 0.5) * cell, (r + 0.5) * cell);
    spots.push({ c, r, qs, outline, extra: outline.map((o) => params.outlineWeight * o), x: b.x, y: b.y });
  }
  if (spots.length === 0) return null;
  const scored = S.locator.errorsAt(spots, samples, S.color, fineSamples, params.shapeKeep)
    .map((s) => {
      // Picture error plus outline mismatch (scaled: a good outline fit is ~0.002, a wrong one 0.01-0.1).
      const total = s.err.map((e, q) => e + params.outlineWeight * s.outline[q]);
      const q = [0, 1, 2, 3].reduce((a, b) => (total[b] < total[a] ? b : a));
      return { ...s, q, e: s.err[q], t: total[q] };
    })
    .filter((s) => Number.isFinite(s.t))
    .sort((a, b) => a.t - b.t);
  const best = scored[0], second = scored[1];
  if (!best) return null;
  // The slot's picture must match about as well as the best spot anywhere (the piece may belong elsewhere).
  // Plain pieces (sky, water) match many spots about equally, so shape may decide among them; for pieces with
  // detail the picture must match the slot nearly as well as anywhere.
  if (best.e > global.error * (plain ? params.shapeSlack : params.shapeSlackDetailed)) return null;
  // Totals can be negative (outline evidence), so measure the lead over the runner-up relative to the picture
  // error scale.
  const confidence = second ? Math.min(1, Math.max(0, (second.t - best.t) / (Math.abs(second.t) + best.e))) : Math.min(1, global.confidence + 0.3);
  if (confidence <= global.confidence) return null;
  return { x: best.x, y: best.y, q: best.q, error: best.e, confidence };
}

/** Area of a closed polygon of {x, y} points. */
function polygonArea(pts) {
  let s = 0;
  for (let i = 0; i < pts.length; i++) { const p = pts[i], q = pts[(i + 1) % pts.length]; s += p.x * q.y - q.x * p.y; }
  return Math.abs(s) / 2;
}

/** Colour variation (Lab standard deviation) across a piece's samples. */
function textureOf(sm) {
  const n = sm.l.length;
  if (n < 2) return 0;
  let v = 0;
  for (const ch of [sm.l, sm.a, sm.b]) {
    let m = 0;
    for (let i = 0; i < n; i++) m += ch[i];
    m /= n;
    for (let i = 0; i < n; i++) v += (ch[i] - m) ** 2;
  }
  return Math.sqrt(v / n);
}

/** A loose piece in photo coordinates, with where it belongs. */
function describePiece(S, p, m, id, ox, oy) {
  const { grid, cell, bodyFull, affine, boxCells, toPhoto } = S;
  const cellOf = (v, cells) => Math.min(cells - 1, Math.max(0, Math.floor(v / cell)));
  const au = [Math.cos(p.angle), Math.sin(p.angle)], av = [-Math.sin(p.angle), Math.cos(p.angle)];
  const half = bodyFull / 2;
  const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([su, sv]) => ({
    x: p.cx + ox + au[0] * su * half + av[0] * sv * half,
    y: p.cy + oy + au[1] * su * half + av[1] * sv * half,
  }));
  let up = null, placement = null;
  if (m) {
    // Box "up" is (0,-1); find (u,v) with rot_q(u,v) = (0,-1), then express it in photo coordinates.
    const [u, v] = [[0, -1], [-1, 0], [0, 1], [1, 0]][m.q & 3];
    up = { x: au[0] * u + av[0] * v, y: au[1] * u + av[1] * v };
    const q = fromBox(affine, m.x, m.y);
    const col = cellOf(q.x, grid.cols), row = cellOf(q.y, grid.rows);
    placement = {
      col,
      row,
      q: m.q, // quarter turns from the piece's own frame to the puzzle's
      boxCenter: { x: boxCells.x0 + (col + 0.5) * boxCells.cw, y: boxCells.y0 + (row + 0.5) * boxCells.ch },
      boxCellSize: (boxCells.cw + boxCells.ch) / 2,
      photoTarget: toPhoto ? toPhoto((col + 0.5) * cell, (row + 0.5) * cell) : null,
      confidence: m.confidence,
      rawConfidence: m.confidence,
      matchError: m.error,
    };
  }
  return {
    id,
    center: { x: p.cx + ox, y: p.cy + oy },
    bodySize: bodyFull,
    corners,
    // The piece's actual detected outline, for highlighting exactly what was found.
    outline: p.outline.map(([x, y]) => ({ x: x + 0.5 + ox, y: y + 0.5 + oy })),
    up,
    placement,
  };
}

/** The analysis so far (pieces from all scanned sections). */
function result(S) {
  const { grid, cell } = S;
  const cellOf = (v, cells) => Math.min(cells - 1, Math.max(0, Math.floor(v / cell)));
  // Two pieces claiming the same cell: trust the more confident one.
  const byCell = new Map();
  S.pieces.forEach((p, i) => {
    if (!p.placement) return;
    p.placement.confidence = p.placement.rawConfidence;
    const key = p.placement.row * grid.cols + p.placement.col;
    if (!byCell.has(key)) byCell.set(key, []);
    byCell.get(key).push(i);
  });
  for (const list of byCell.values()) {
    if (list.length < 2) continue;
    const keep = list.reduce((a, b) => (S.pieces[b].placement.rawConfidence > S.pieces[a].placement.rawConfidence ? b : a));
    for (const i of list) if (i !== keep) S.pieces[i].placement.confidence *= 0.3;
  }
  const warnings = [...S.warnings];
  if (S.clumps > 0) warnings.push(`${S.clumps} group(s) of touching or overlapping pieces were skipped. Spread pieces apart so they don't touch.`);
  if (S.cutOff > 0) warnings.push('Pieces touching the edge of the photo or lying off the mat are skipped.');
  if (S.order.length === 0) warnings.push('No pieces found. Lay pieces picture-side up on a plain surface that contrasts with them.');
  const pieces = S.pieces.map((p) => ({ ...p, placement: p.placement && { ...p.placement } }));
  return {
    grid,
    pieces,
    suggestions: suggestPairs(pieces, S.puzzlePos.map((q) => q || { x: 0, y: 0 }), cell),
    warnings,
    board: S.boardInfo,
    boxCells: S.boxCells,
    // The box picture the cells refer to (re-drawn when the alignment was polished), if it changed.
    boxImage: S.box !== S.originalBox ? S.box : null,
    boxQuad: S.boxQuad, // where the puzzle's corners lie in the original box picture (when re-drawn)
    scan: {
      total: S.order.length,
      scanned: S.scanned.length,
      sections: S.order.map((i) => ({ ...S.tiles[i].core, done: S.scanned.includes(i) })),
    },
  };
}

/** H maps puzzle work pixels -> analysis photo pixels; return one mapping cell units -> original photo pixels. */
function scaleH(H, toOriginal, cell) {
  const S = [toOriginal, 0, 0, 0, toOriginal, 0, 0, 0, 1];
  const C = [cell, 0, 0, 0, cell, 0, 0, 0, 1];
  const mul = (A, B) => Array.from({ length: 9 }, (_, k) => {
    const r = Math.floor(k / 3), c = k % 3;
    return A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c];
  });
  return mul(mul(S, H), C);
}

function samplePiece(p, img, bodyPx, params) {
  const g = params.sampleGrid, span = params.sampleSpan;
  const cos = Math.cos(p.angle), sin = Math.sin(p.angle);
  const er = Math.max(2, bodyPx * 0.04);
  const u = [], v = [], l = [], a = [], b = [];
  for (let j = 0; j < g; j++) for (let i = 0; i < g; i++) {
    const su = -span / 2 + (span * i) / (g - 1), sv = -span / 2 + (span * j) / (g - 1);
    const x = p.cx + (cos * su - sin * sv) * bodyPx;
    const y = p.cy + (sin * su + cos * sv) * bodyPx;
    // Only samples well inside the piece (eroded mask), away from shadows and edges.
    if (!inMask(p, x, y) || !inMask(p, x + er, y) || !inMask(p, x - er, y) || !inMask(p, x, y + er) || !inMask(p, x, y - er)) continue;
    u.push(su); v.push(sv);
    l.push(img.l.sample(x, y)); a.push(img.a.sample(x, y)); b.push(img.b.sample(x, y));
  }
  const F = Float32Array;
  return { u: F.from(u), v: F.from(v), l: F.from(l), a: F.from(a), b: F.from(b) };
}

function stats(values) {
  let m = 0;
  for (const x of values) m += x;
  m /= values.length;
  let v = 0;
  for (const x of values) v += (x - m) ** 2;
  return [m, Math.sqrt(v / values.length)];
}

/** Half-strength correction: the loose pieces may show only part of the picture. */
function initialColorModel(samples, box) {
  const cat = (key) => samples.flatMap((s) => Array.from(s[key]));
  const pl = cat('l'), pa = cat('a'), pb = cat('b');
  if (pl.length === 0) return identityColor();
  const [mpl, spl] = stats(pl), [mpa] = stats(pa), [mpb] = stats(pb);
  const [mbl, sbl] = stats(box.l.data), [mba] = stats(box.a.data), [mbb] = stats(box.b.data);
  const gain = spl > 1e-3 ? 1 + 0.5 * (Math.min(1.6, Math.max(0.6, sbl / spl)) - 1) : 1;
  const target = mpl + 0.5 * (mbl - mpl);
  return { gainL: gain, offL: target - gain * mpl, gainA: 1, offA: (mba - mpa) * 0.3, gainB: 1, offB: (mbb - mpb) * 0.3 };
}

function identityColor() { return { gainL: 1, offL: 0, gainA: 1, offA: 0, gainB: 1, offB: 0 }; }

/** Least-squares per-channel gain/offset from the more confident half of the matches. */
function fitColorModel(samples, matches, locator) {
  const good = matches.map((m, i) => i).filter((i) => matches[i]).sort((a, b) => matches[b].confidence - matches[a].confidence);
  const use = good.slice(0, Math.max(3, good.length >> 1)).filter((i) => matches[i].confidence > 0.1);
  if (use.length < 3) return null;
  const xs = [[], [], []], ys = [[], [], []];
  for (const i of use) {
    const s = samples[i], bc = locator.boxColorsAt(matches[i], s);
    for (let k = 0; k < s.u.length; k++) {
      xs[0].push(s.l[k]); ys[0].push(bc.l[k]);
      xs[1].push(s.a[k]); ys[1].push(bc.a[k]);
      xs[2].push(s.b[k]); ys[2].push(bc.b[k]);
    }
  }
  const fit = (x, y) => {
    const [mx] = stats(x), [my] = stats(y);
    let sxy = 0, sxx = 0;
    for (let i = 0; i < x.length; i++) { sxy += (x[i] - mx) * (y[i] - my); sxx += (x[i] - mx) ** 2; }
    const gain = sxx > 1e-6 ? Math.min(1.6, Math.max(0.6, sxy / sxx)) : 1;
    return [gain, my - gain * mx];
  };
  const [gainL, offL] = fit(xs[0], ys[0]), [gainA, offA] = fit(xs[1], ys[1]), [gainB, offB] = fit(xs[2], ys[2]);
  return { gainL, offL, gainA, offA, gainB, offB };
}

/** Pairs of loose pieces whose locations are neighbouring cells, best first. */
function suggestPairs(pieces, matches, cell) {
  const out = [];
  for (let i = 0; i < pieces.length; i++) for (let j = i + 1; j < pieces.length; j++) {
    const pi = pieces[i].placement, pj = pieces[j].placement;
    if (!pi || !pj) continue;
    if (Math.abs(pj.col - pi.col) + Math.abs(pj.row - pi.row) !== 1) continue;
    // The refined positions should also be about one cell apart.
    const d = Math.hypot(matches[j].x - matches[i].x, matches[j].y - matches[i].y);
    const consistency = Math.exp(-(((d - cell) / (0.35 * cell)) ** 2));
    const score = Math.min(pi.confidence, pj.confidence) * consistency;
    const [anchor, mover] = pi.confidence >= pj.confidence ? [pieces[i], pieces[j]] : [pieces[j], pieces[i]];
    const dc = mover.placement.col - anchor.placement.col, dr = mover.placement.row - anchor.placement.row;
    const direction = Object.keys(DIRECTIONS).find((k) => DIRECTIONS[k].dc === dc && DIRECTIONS[k].dr === dr);
    out.push({ anchor: anchor.id, mover: mover.id, direction, score });
  }
  return out.sort((a, b) => b.score - a.score);
}
