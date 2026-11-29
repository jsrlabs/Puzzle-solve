// Runs the solver off the main thread so the page stays responsive.
// On "start" it sends a first result as soon as the busiest part of the table photo has been looked at, then
// looks at the other parts in the background, sending an updated result ("update") after each one. Those parts
// are shared out to a few helper workers (pool.js) when the device has the cores for it, so they are looked at
// in parallel; otherwise one after another here.
import { warpQuad } from './engine/geometry.js';
import { RgbaImage } from './engine/images.js';
import { cropTile, exportSession, mergeTile, prepare, scan } from './engine/solver.js';

/** How many helper workers to use: leave a core for the page, at most 4 (each holds a copy of the box picture). */
function helperCount(sections) {
  if (typeof Worker === 'undefined') return 0; // no nested workers in this browser
  const cores = self.navigator?.hardwareConcurrency || 2;
  const n = Math.min(sections, 4, cores - 1);
  return n >= 2 ? n : 0;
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
  const sendUpdate = (session) => {
    const result = scan(session, { maxSections: 0, stopScore: Infinity }); // nothing new scanned: the result so far
    result.boxImage = null; // already sent with the first result
    self.postMessage({ id: msg.id, type: 'result', kind: 'update', result, done: result.scan.scanned >= result.scan.total });
  };
  try {
    // Straighten the box picture at full resolution (the page only made a preview-size copy).
    progress(0, 0.05)(0, 'Straightening the box picture');
    const rawBox = new RgbaImage(msg.box.width, msg.box.height, msg.box.data);
    const box = msg.quad ? warpQuad(rawBox, msg.quad, 4096) : rawBox;
    const session = prepare(
      box,
      new RgbaImage(msg.pieces.width, msg.pieces.height, msg.pieces.data),
      msg.grid,
      progress(0.05, 0.7),
    );
    // First part of the photo: answer right away.
    const result = scan(session, { maxSections: 1, stopScore: Infinity }, progress(0.7, 1));
    // The page shows the box picture the cells refer to: re-drawn by the engine if it polished the alignment,
    // otherwise the straightened one.
    result.boxImage ??= session.box;
    self.postMessage({ id: msg.id, type: 'result', kind: 'start', result, done: result.scan.scanned >= result.scan.total });
    // The rest in the background: in parallel if possible, else (or if the helpers fail) one part at a time.
    const left = () => session.order.filter((i) => !session.scanned.includes(i));
    const helpers = helperCount(left().length);
    if (helpers) {
      try {
        await scanWithHelpers(session, helpers, post, sendUpdate);
      } catch (err) {
        console.warn('Helper workers failed; continuing here:', err);
      }
    }
    while (left().length) {
      const n = session.scanned.length, total = session.order.length;
      scan(session, { maxSections: 1, stopScore: Infinity }, progress(n / total, (n + 1) / total));
      sendUpdate(session);
    }
  } catch (err) {
    self.postMessage({ id: msg.id, type: 'error', message: String(err?.message ?? err) });
  }
};

/**
 * Shares the sections not yet scanned out to `count` helper workers (busiest first), merging each answer into
 * the session as it arrives and sending an update. Resolves when all are merged; rejects (after stopping the
 * helpers) if one fails, leaving the sections not merged for the caller to do itself.
 */
function scanWithHelpers(session, count, post, sendUpdate) {
  return new Promise((resolve, reject) => {
    const queue = session.order.filter((i) => !session.scanned.includes(i));
    const total = session.order.length, partial = new Map();
    const snapshot = exportSession(session);
    const workers = [];
    let finished = false;
    const stop = () => { finished = true; for (const w of workers) w.terminate(); };
    const fail = (why) => { if (!finished) { stop(); reject(new Error(why)); } };
    const report = () => {
      let f = session.scanned.length;
      for (const v of partial.values()) f += v;
      post(Math.min(1, f / total), `Looking at the rest of your photo (${workers.length} parts at once)`);
    };
    const next = (w) => {
      const i = queue.shift();
      if (i === undefined) return;
      const tile = session.tiles[i];
      const job = cropTile(session.photo, tile);
      partial.set(i, 0);
      w.postMessage({ type: 'tile', tile, job: { img: { width: job.img.width, height: job.img.height, data: job.img.data }, edges: job.edges } }, [job.img.data.buffer]);
    };
    for (let k = 0; k < count; k++) {
      let w;
      try {
        w = new Worker(new URL('./pool.js', import.meta.url), { type: 'module' });
      } catch (err) {
        if (workers.length === 0) return reject(err);
        break; // fewer helpers than hoped
      }
      workers.push(w);
      w.onerror = (ev) => fail(`helper crashed: ${ev.message || 'unknown error'}`);
      w.onmessage = (ev) => {
        if (finished) return;
        const m = ev.data;
        if (m.type === 'ready') next(w);
        else if (m.type === 'progress') { partial.set(m.tile, m.fraction); report(); }
        else if (m.type === 'part') {
          partial.delete(m.part.tile);
          mergeTile(session, m.part);
          sendUpdate(session);
          report();
          if (session.scanned.length >= total) { stop(); resolve(); } else next(w);
        } else if (m.type === 'error') fail(m.message);
      };
      w.postMessage({ type: 'init', session: snapshot });
    }
    report();
  });
}
