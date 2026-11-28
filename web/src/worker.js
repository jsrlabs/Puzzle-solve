// Runs the solver off the main thread so the page stays responsive.
// On "start" it sends a first result as soon as the busiest part of the table photo has been looked at, then
// keeps looking at the other parts in the background, sending an updated result ("update") after each one.
import { warpQuad } from './engine/geometry.js';
import { RgbaImage } from './engine/images.js';
import { prepare, scan } from './engine/solver.js';

self.onmessage = (e) => {
  const msg = e.data;
  if (msg.type !== 'start') return;
  let lastPost = 0;
  const progress = (from, to) => (fraction, message) => {
    const now = Date.now();
    if (now - lastPost > 50 || fraction >= 1) {
      lastPost = now;
      self.postMessage({ id: msg.id, type: 'progress', fraction: from + (to - from) * fraction, message });
    }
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
    let result = scan(session, { maxSections: 1, stopScore: Infinity }, progress(0.7, 1));
    // The page shows the box picture the cells refer to: re-drawn by the engine if it polished the alignment,
    // otherwise the straightened one.
    result.boxImage ??= session.box;
    self.postMessage({ id: msg.id, type: 'result', kind: 'start', result, done: result.scan.scanned >= result.scan.total });
    // The rest, one part at a time, in the background.
    while (result.scan.scanned < result.scan.total) {
      const n = result.scan.scanned, total = result.scan.total;
      result = scan(session, { maxSections: 1, stopScore: Infinity }, progress(n / total, (n + 1) / total));
      result.boxImage = null; // already sent with the first result
      self.postMessage({ id: msg.id, type: 'result', kind: 'update', result, done: result.scan.scanned >= total });
    }
  } catch (err) {
    self.postMessage({ id: msg.id, type: 'error', message: String(err?.message ?? err) });
  }
};
