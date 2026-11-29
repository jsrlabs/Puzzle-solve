// A helper worker: scans sections of the table photo in parallel with other helpers. The main worker
// (worker.js) prepares the session, sends it here once ("init"), then sends sections one at a time ("tile");
// each answer ("part") is merged into the result there.
import { RgbaImage } from './engine/images.js';
import { importSession, scanTile, segmentCrop } from './engine/solver.js';

let session = null;

self.onmessage = (e) => {
  const msg = e.data;
  try {
    if (msg.type === 'init') {
      session = importSession(msg.session);
      self.postMessage({ type: 'ready' });
    } else if (msg.type === 'tile') {
      const { tile, job } = msg;
      const img = new RgbaImage(job.img.width, job.img.height, job.img.data);
      const seg = segmentCrop({ img, edges: job.edges }, session.params, session.given);
      let last = 0;
      const part = scanTile(session, tile, seg, (f) => {
        const now = Date.now();
        if (now - last > 100) { last = now; self.postMessage({ type: 'progress', tile: tile.index, fraction: f }); }
      });
      self.postMessage({ type: 'part', part });
    }
  } catch (err) {
    self.postMessage({ type: 'error', message: String(err?.message ?? err) });
  }
};
