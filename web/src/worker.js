// Runs the solver off the main thread so the page stays responsive.
// On "start" it sends a first result as soon as the busiest part of the table photo has been looked at, then
// looks at the other parts in the background, sending an updated result ("update") after each one.
//
// When the device has the cores for it, a few helper workers (pool.js) share the work:
//  * this worker and the helpers match the first part's pieces between them, for a quicker first answer;
//  * then the helpers scan the remaining parts in parallel.
// Without helpers (or if one fails) the same work is done here, one step after another.
import { warpQuad } from './engine/geometry.js';
import { RgbaImage } from './engine/images.js';
import { cropTile, ensureColorModel, exportSession, matchPieces, mergeTile, prepare, sampleTile, scan } from './engine/solver.js';

/** How many helper workers to use: leave a core for the page, at most 4 (each holds a copy of the box picture). */
function helperCount() {
  if (typeof Worker === 'undefined') return 0; // no nested workers in this browser
  const cores = self.navigator?.hardwareConcurrency || 2;
  const n = Math.min(4, cores - 1);
  return n >= 2 ? n : 0;
}

/** A small set of helper workers. Each answers its requests in order, so replies are matched up by queue. */
class Helpers {
  constructor(n, onProgress) {
    this.workers = [];
    this.dead = false;
    for (let k = 0; k < n; k++) {
      const w = new Worker(new URL('./pool.js', import.meta.url), { type: 'module' });
      const h = { w, pending: [] };
      w.onmessage = (e) => {
        const m = e.data;
        if (m.type === 'progress') return onProgress(m);
        const p = h.pending.shift();
        if (!p) return;
        if (m.type === 'error') { p.reject(new Error(m.message)); this.stop(); } else p.resolve(m);
      };
      w.onerror = (e) => { e.preventDefault?.(); this.fail(new Error(`helper crashed: ${e.message || 'unknown error'}`)); };
      this.workers.push(h);
    }
  }

  get size() { return this.workers.length; }

  request(k, msg, transfer = []) {
    if (this.dead) return Promise.reject(new Error('helpers stopped'));
    const h = this.workers[k];
    return new Promise((resolve, reject) => {
      h.pending.push({ resolve, reject });
      h.w.postMessage(msg, transfer);
    });
  }

  fail(err) {
    for (const h of this.workers) for (const p of h.pending.splice(0)) p.reject(err);
    this.stop();
  }

  stop() {
    this.dead = true;
    for (const h of this.workers) { h.w.terminate(); for (const p of h.pending.splice(0)) p.reject(new Error('helpers stopped')); }
  }
}

/** A section cut out of the photo, ready to post (its pixels transferred, not copied). */
function job(photo, tile) {
  const { img, edges } = cropTile(photo, tile);
  return [{ img: { width: img.width, height: img.height, data: img.data }, edges }, [img.data.buffer]];
}

self.onmessage = async (e) => {
  const msg = e.data;
  if (msg.type !== 'start') return;
  let lastPost = 0;
  const post = (fraction, message) => {
    const now = Date.now();
    if (now - lastPost > 50 || fraction >= 1) {
      lastPost = now;
      self.postMessage({ id: msg.id, type: 'progress', fraction, message });
    }
  };
  const progress = (from, to) => (fraction, message) => post(from + (to - from) * fraction, message);
  const sendResult = (session, kind) => {
    const result = scan(session, { maxSections: 0, stopScore: Infinity }); // nothing new scanned: the result so far
    if (kind === 'start') result.boxImage ??= session.box; // the box picture the cells refer to
    else result.boxImage = null; // already sent with the first result
    self.postMessage({ id: msg.id, type: 'result', kind, result, done: result.scan.scanned >= result.scan.total });
  };

  // Progress of shared-out work: a fraction per piece of work in flight, plus whatever `stage.base()` says is done.
  const partial = new Map();
  let stage = null; // { from, to, total, base, message }
  const onProgress = (m) => {
    if (!stage) return;
    partial.set(m.key, m.fraction);
    let f = stage.base();
    for (const v of partial.values()) f += v;
    post(stage.from + (stage.to - stage.from) * Math.min(1, f / stage.total), stage.message);
  };

  let helpers = null;
  try {
    // Started now so they have loaded by the time there is work for them.
    const n = helperCount();
    if (n) helpers = new Helpers(n, onProgress);
  } catch (err) {
    console.warn('No helper workers:', err);
    helpers = null;
  }

  try {
    // Straighten the box picture at full resolution (the page only made a preview-size copy).
    progress(0, 0.05)(0, 'Straightening the box picture');
    const rawBox = new RgbaImage(msg.box.width, msg.box.height, msg.box.data);
    const box = msg.quad ? warpQuad(rawBox, msg.quad, 4096) : rawBox;
    const photo = new RgbaImage(msg.pieces.width, msg.pieces.height, msg.pieces.data);
    const session = prepare(box, photo, msg.grid, progress(0.05, 0.7));

    // First part of the photo: answer as soon as possible.
    let firstDone = false;
    const firstIndex = session.order[0];
    if (helpers && firstIndex !== undefined && session.first) {
      try {
        const snapshot = exportSession(session);
        await Promise.all(helpers.workers.map((_, k) => helpers.request(k, { type: 'init', session: snapshot })));
        const sampled = sampleTile(session, session.tiles[firstIndex], session.first);
        ensureColorModel(session, sampled);
        // Share the pieces out in contiguous runs between this worker and the helpers; put them back together
        // in the same order (so the result is the same as matching them all here).
        const shares = helpers.size + 1, N = sampled.pieces.length;
        const run = (j) => [Math.round((j * N) / shares), Math.round(((j + 1) * N) / shares)];
        partial.clear();
        stage = { from: 0.7, to: 1, total: shares, base: () => 0, message: `Matching pieces in part 1 of ${session.order.length}` };
        const asked = helpers.workers.map((_, k) => {
          const [a, b] = run(k + 1);
          return helpers.request(k, {
            type: 'match',
            key: `m${k}`,
            sampled: {
              ox: sampled.ox, oy: sampled.oy, pieces: sampled.pieces.slice(a, b),
              samples: sampled.samples.slice(a, b), fine: sampled.fine && sampled.fine.slice(a, b),
            },
          });
        });
        const [a0, b0] = run(0);
        const mine = matchPieces(session, sampled, a0, b0, (f) => onProgress({ key: 'mine', fraction: f }));
        const answers = [mine, ...(await Promise.all(asked))];
        stage = null;
        mergeTile(session, {
          tile: firstIndex, clumps: sampled.clumps, cutOff: sampled.cutOff,
          pieces: answers.flatMap((r) => r.pieces), puzzlePos: answers.flatMap((r) => r.puzzlePos),
        });
        session.first = null;
        firstDone = true;
      } catch (err) {
        console.warn('Helper workers failed; continuing here:', err);
        stage = null;
        helpers?.stop();
        helpers = null;
      }
    }
    if (!firstDone) scan(session, { maxSections: 1, stopScore: Infinity }, progress(0.7, 1));
    sendResult(session, 'start');

    // The rest in the background: in parallel if possible, else (or if the helpers fail) one part at a time.
    const left = () => session.order.filter((i) => !session.scanned.includes(i));
    if (helpers && left().length) {
      try {
        await scanRest(session, helpers, sendResult, (s) => { stage = s; partial.clear(); }, (key) => partial.delete(key));
      } catch (err) {
        console.warn('Helper workers failed; continuing here:', err);
      }
    }
    helpers?.stop();
    while (left().length) {
      const n = session.scanned.length, total = session.order.length;
      scan(session, { maxSections: 1, stopScore: Infinity }, progress(n / total, (n + 1) / total));
      sendResult(session, 'update');
    }
  } catch (err) {
    helpers?.stop();
    self.postMessage({ id: msg.id, type: 'error', message: String(err?.message ?? err) });
  }
};

/**
 * Scans the sections not yet scanned with the helpers, each taking the next section (busiest first) as it
 * finishes one, merging answers as they arrive. Rejects if a helper fails, leaving the sections not merged for
 * the caller.
 */
function scanRest(session, helpers, sendResult, setStage, finished) {
  const queue = session.order.filter((i) => !session.scanned.includes(i));
  const total = session.order.length;
  setStage({
    from: 0, to: 1, total, base: () => session.scanned.length,
    message: `Looking at the rest of your photo (${helpers.size} parts at once)`,
  });
  return new Promise((resolve, reject) => {
    const give = (k) => {
      const index = queue.shift();
      if (index === undefined) return;
      const tile = session.tiles[index];
      const [payload, transfer] = job(session.photo, tile);
      helpers.request(k, { type: 'tile', key: `t${index}`, tile, job: payload }, transfer).then((m) => {
        finished(`t${index}`);
        mergeTile(session, m.part);
        sendResult(session, 'update');
        if (session.scanned.length >= total) resolve();
        else give(k);
      }, reject);
    };
    for (let k = 0; k < helpers.size; k++) give(k);
  });
}
