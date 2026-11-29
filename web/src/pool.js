// A helper worker: does part of the analysis in parallel with other helpers, for the main worker (worker.js).
// It answers each message in the order received:
//   init   the prepared session (plain data)         -> ready
//   match  match some pieces of a sampled section    -> matched
//   tile   scan a whole section (cut out and sent)   -> part
// plus "progress" messages along the way, and "error" if something fails.
import { RgbaImage } from './engine/images.js';
import { importSession, matchPieces, scanTile, segmentCrop } from './engine/solver.js';

let session = null;

self.onmessage = (e) => {
  const msg = e.data;
  let last = 0;
  const progress = (f) => {
    const now = Date.now();
    if (now - last > 100) { last = now; self.postMessage({ type: 'progress', key: msg.key, fraction: f }); }
  };
  try {
    if (msg.type === 'init') {
      session = importSession(msg.session);
      self.postMessage({ type: 'ready' });
    } else if (msg.type === 'match') {
      const r = matchPieces(session, msg.sampled, 0, msg.sampled.pieces.length, progress);
      self.postMessage({ type: 'matched', ...r });
    } else if (msg.type === 'tile') {
      const img = new RgbaImage(msg.job.img.width, msg.job.img.height, msg.job.img.data);
      const tileSeg = segmentCrop({ img, edges: msg.job.edges }, session.params, session.given);
      const part = scanTile(session, msg.tile, tileSeg, progress);
      self.postMessage({ type: 'part', part });
    }
  } catch (err) {
    self.postMessage({ type: 'error', message: String(err?.message ?? err) });
  }
};
