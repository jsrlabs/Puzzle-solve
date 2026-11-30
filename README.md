# Puzzle Helper

A web app that helps you solve jigsaw puzzles. It runs entirely in the browser, on a phone or a computer. Photos are processed on your device and never uploaded.

You take two photos:

1. **The box picture.** It doesn't have to be straight: the app finds the picture on the box (ignoring the frame
   and background) and straightens it. You can adjust the four corners if needed.
2. **Your table**: loose pieces spread picture-side up, and the puzzle you've started if you have one.

If the started puzzle (for example the border) is in the photo, the app recognises it:

* It lines the box picture up with what's assembled and marks those pieces as already placed.
* It measures the real layout from it (e.g. 38 × 27 for a "1000 piece" puzzle).
* It ignores the assembled pieces when looking for loose ones.

Then it tells you which **one piece** to place next:

* When your board is empty, it starts with a **corner** piece.
* After that, every suggested piece **connects to a piece already on your board**.
* It shows a **composite image**: your board, with placed areas tinted and the rest dimmed, next to the photo of your table. A big arrow runs from the piece to its spot. When the started puzzle is in the photo, the arrow points at the real spot on it.
* An arrow drawn on the piece shows which way is "up" (the top of your puzzle), and the text says how far to turn it.
* Close-ups show the piece and where it goes, both in the box picture and on your table. **Save image** shares or downloads the composite.

Photos are analysed at full resolution (up to 4096 px), in sections. The app first looks at a reduced copy of the whole photo, to find your board and the layout. Then it scans the busiest part of the table at full detail and shows a suggestion straight away.

The other parts of the photo are scanned in the background while you work. The suggestion on screen doesn't change under you; newly found pieces are used from your next tap. If the shown piece is only a guess and a confident one turns up meanwhile, a button offers to switch to it.

Tap **Placed it! Next** for the next piece. When none of the loose pieces connect any more, take a new photo; your board progress is kept. You can fix the app's idea of what is placed with **Mark pieces already placed**.

### Reporting a wrong suggestion

**Report a problem with this suggestion** (under the Placed / Skip buttons) makes a report about the current suggestion and opens a new issue on this repository.

The report holds the numbers behind the suggestion, plus small pictures:
* the piece;
* where it was sent in the box picture, and the whole box picture with that spot marked;
* the same spot on your table.

The pictures are stored as text inside the report, so a single paste carries everything, even on a phone (pasting images into GitHub from a phone browser is unreliable). Paste the report as the issue description and submit; the app copies it to the clipboard first.

The repository is public, so reports (including those small pictures) are public too.

To get reports diagnosed, ask Claude in a session with access to this repository to "diagnose the new puzzle reports", or run `/diagnose-reports`. The procedure is in `.claude/skills/diagnose-reports/SKILL.md`. It only looks at issues opened by the repository owner, and posts one diagnosis comment per new report. To unpack a report yourself, save the issue text to a file and run `node tools/decode-report.mjs report.md out/`.

## Getting good results

* Use a plain mat or cloth that contrasts with the pieces. A black puzzle mat works well.
* Spread the pieces so they don't touch or overlap. Pieces lying on top of each other, or off the mat, are skipped.
* Shoot from straight above in even light, without a flash, with the whole mat in the frame.
* Enter the piece count printed on the box. If the app gets the layout wrong, enter the exact columns and rows.
* Each suggestion shows its confidence, as a word and a number from 0 to 1.
  * Below 0.2 a match is only a guess. While parts of the photo are still being scanned, the app keeps looking instead of showing one. Once the whole photo has been scanned and no confident piece exists, it shows the best guess with an amber "Best guess" badge.
  * Plain pieces (sky, water) are flagged and ranked below pieces with detail, because many spots look alike.

## Web app (`web/`)

No build step and no dependencies: plain HTML, CSS and JavaScript modules.

| Path | What it is |
| --- | --- |
| `web/index.html`, `styles.css`, `src/app.js` | The UI: photo capture, crop editor, results with drawn overlays. |
| `web/src/worker.js` | Runs the solver in a Web Worker so the page stays responsive. With helper workers, it matches the busiest part's pieces together with them for the first suggestion, then shares the remaining parts out to them. |
| `web/src/pool.js` | A helper worker for `worker.js`. It uses up to 4 helpers, one fewer than the device's cores, and none on 1–2 core devices. If a helper fails, the rest is done one step at a time as before. On the hometown photos in Chromium on 4 cores: first suggestion 10.2 → 9.7 s, whole photo 23.8 → 16.3 s. Most of the first suggestion's time is preparation (finding and aligning the started puzzle), which runs one step after another. |
| `web/src/engine/` | The solver and the next-piece planner (see "How the solver works" below). Pure JavaScript, no DOM, so it also runs in Node. |
| `web/test/` | Node tests: synthetic puzzles (pieces land in the right place, a simulated placing session), plus real photos from `testdata/`. |
| `testdata/` | Real photos used by the tests: a box shot at an angle, and a table with the border assembled. Kept outside `web/` so they aren't published with the site. |

**Matching benchmark.** `npm run bench` treats each piece of the assembled border in the real test photo as if it were loose and counts how often the matcher puts it back in its own cell. Pieces whose spot isn't visible in the box art (under the title banner, or past the edge of the box art) don't count. `WITH_CV=1 npm run bench` adds OpenCV.js template matching for comparison: it was a little more accurate (87% vs 82% at the time) but about 9× slower, plus a 10 MB download, so the app doesn't use it. The answer key comes from the app's own board alignment, so treat the numbers as relative.

**Run it locally.** The page uses module workers, so it must be served over HTTP; opening `index.html` as a file won't work:

```sh
cd web
npm start        # serves on http://localhost:8080 (or: python3 -m http.server 8080)
npm ci           # once: installs the JPEG decoder the tests use
npm test         # solver tests (Node 20+)
```

To try it on your phone, open the page from a computer on the same network, or use the hosted version below. Browsers only allow the camera over HTTPS or `localhost`; the "Choose photo" button works anywhere.

**Hosting.** `.github/workflows/web.yml` runs the tests and publishes `web/` to GitHub Pages from the default branch. One-time setup: in the repository's Settings → Pages, set Source to "GitHub Actions". Any static host works too (Netlify, Cloudflare Pages, S3, …): upload the `web/` folder.

## Android app (paused)

`app/` (Android, Jetpack Compose) and `core/` (the same solver in Kotlin) came first. Work on them is paused in favor of the web app, and they may be out of date.

## Kotlin project layout

| Module | What it is |
| --- | --- |
| `core/` | The solver engine. It is pure Kotlin with no Android or Java APIs, and it has unit tests that run on synthetic puzzles. |
| `app/` | The Android app (Kotlin + Jetpack Compose). It handles the UI, the camera/gallery and drawing the overlays, and calls `core`. |

## How the solver works

The web engine (`web/src/engine/`) is described here. The Kotlin `core/` implements an earlier version (steps 1–3, without
box straightening or board detection).

0. **Straighten the box picture** (`quad.js`, `geometry.js`):
   * Find long straight edges with a restricted Hough transform.
   * Try candidate quadrilaterals made from those edges. Keep the one whose sides lie on real edges, with a plain strip just outside (the frame) and a busier strip inside (the picture). Robust medians mean a banner or logo over the frame doesn't matter.
   * Warp it to a rectangle with a homography.

1. **Find pieces** (`segmenter.js`):
   * The background is the most common color in the photo (the mat), not the photo border, which is often the table.
   * Threshold each pixel's color distance from it, and remove thin printed mat lines.
   * Separate touching pieces with a distance-transform watershed (one seed per piece body), then merge over-split fragments.
   * Anything connected to the photo edge (table, floor) is ignored.
   * For each piece, work out the angle of its square body from the outline. Round knobs cancel out in a 4-fold angle average.
   * Measure the body's center and size, ignoring the knobs.
2. **Locate each piece in the box picture** (`locator.js`). A coarse search over the whole picture nominates the 25 best spots; a second look at three times the detail decides between them:
   * Resample the box picture so every puzzle cell is 16 px.
   * Sample a 12x12 grid of Lab colors from each piece's body.
   * Compare those samples against every position in the box picture, in all four 90° orientations.
   * A rotation-independent mean-color prefilter keeps this fast.
   * Run two passes. The second pass uses a color correction fitted on the first pass's confident matches, which compensates for lighting differences.
   * The second look also compares texture (`texture.js`): a histogram of which way the piece's detail runs and how strong it is, against the box picture at each shortlisted spot. A spot of the right colour but the wrong pattern (dots vs. siding, issue #3) scores worse. On the border pieces of the hometown photo: exact 50 → 53 of 104, within one cell 66 → 69.
   * Confidence is how much better the best location is than the runner-up.
2a. **Use the piece's shape** (`shape.js`, on by default; `useShape` in `DEFAULT_PARAMS`). This mostly helps plain pieces (sky, water), whose colours fit many spots:
   * Trace each loose piece's outline, find its four corners from the turning angle, and read each side's profile (knob, hole or flat, and the exact curve) against the corner-to-corner line.
   * Read each open slot next to the started puzzle from the outline of the placed neighbours in the table photo: what the slot needs on each side, and the curve it must mirror.
   * Slots are read only next to a sizeable connected part of the assembled puzzle (6+ cells), so a loose piece lying inside the border isn't taken for a neighbour.
   * The board's grid drifts by a fraction of a piece across the board (real pieces aren't all the same size). A linear correction is fitted to where the placed pieces' straight edges really are, and the slots are re-read with it (`fitGrid`). On the hometown photo the grid was about 0.4 of a piece off at the top edge; after the fit the typical leftover offset is under 0.05. Each slot then measures any remaining offset from its own neighbours and reads their knobs at the corrected position.
   * The box/board alignment polish from the experiment branch (`refineAlignment`) is merged but off by default: it lines the box picture up better (worst error 1.03 → 0.24 cells) but didn't improve matching on the real photos.
   * Pieces with two or more sides that can't be read aren't placed by shape: that usually means the outline isn't one whole piece. If their outline's area is also off (outside 0.8–1.3 body², a pair of touching pieces or a fragment), they aren't suggested at all (`unclearOutline`; see issue #4).
   * Shape may only override the picture for plain pieces (sky, water): a slot's picture must be within 1.3× of the best match anywhere for them, but within 1.05× for pieces with detail (issues #5–#9).
   * Pieces with three or more unreadable sides, or an outline bigger than 1.6 body², aren't suggested (issues #5, #11).
   * Slots are read only next to cells held by at least two placed neighbours (or on the puzzle's outer edge), so a loose piece lying against the inside of the border isn't taken for a placed one (issue #6).
   * For each piece and rotation that fits a slot's knob/hole needs, add an outline-mismatch cost to the colour error, and re-rank. Pieces placed this way are marked `byShape`.
   * **Every** placement, however it was found, is then checked against the piece's shape (`checkPlacement`):
     * Sides that contradict the puzzle's outer edge (a knob where the edge is, or a flat side inside the puzzle) cut the confidence to 30% and show a warning. This needs only the layout, so it's reliable.
     * Sides that contradict an open slot's neighbours (knob vs hole, or an outline that doesn't follow theirs even allowing for a grid offset) cut it to 70%, with no warning: on real photos this depends on how well the board's grid lines up. When both disagree, it's treated like an edge conflict: 30% and a warning (issue #10).
   * Guesses below 0.1 confidence aren't shown; the page suggests a new photo instead (issue #7).
     * A side outline that follows the neighbours' closely raises the confidence by 20%.
     * On the synthetic puzzles this flags 5 of 17 wrong placements and none of about 190 right ones.
   * Benchmark (`npm run bench:shape`, synthetic puzzle with a plain sky row and varied knobs): plain pieces placed right went from 1 of 12 (colour only) to 9 of 12 (with outlines).
   * OpenCV's `matchShapes` (Hu moments) was tried for comparing side curves. It ranked about the same as the simple squared-difference used here, so OpenCV (about 10 MB) isn't used.
2b. **Find the started puzzle** (`board.js`):
   * The assembled part is the table photo's best "picture quadrilateral" (same detector as for the box).
   * The box picture is aligned to it in each possible rotation: a scale/shift registration (box art is often cropped a little differently from the real puzzle), then a fine-tuning of the four corners.
   * Cells whose content matches are marked placed, rejecting cells that show bare mat. Isolated matches are dropped and small gaps along the edge are filled.
   * The colour correction for loose pieces is fitted on these cells.
   * The layout (columns × rows) is measured from the board's size in piece widths.
2c. **Polish the alignment** (`board.js`, `refineBoxAlignment`): the coarse alignment above only shifts and stretches the box picture evenly. Here the puzzle's four corners in the box picture are moved, coarse-to-fine, to maximise how well picture content matches across the placed cells (ignoring the worst 30%, such as cells under a title banner). The box picture is then re-drawn so every puzzle cell sits on an exact grid. `node test/alignment-check.js` scores this against hand-marked features in `testdata/alignment-points.json`.
3. **Choose the next piece** (web: `planner.js`): among loose pieces whose cell is free and next to a placed cell, pick the most confident match, with a bonus for touching several placed pieces. When nothing connects, pick the most confident corner piece. (The Kotlin `PuzzleSolver` instead suggests pairs of loose pieces to join.)

## Building the Android app (paused)

* **Android app:** open the project in Android Studio, or run `./gradlew :app:assembleDebug`. Requirements are the Android SDK (API 35) and JDK 17+. The app needs Android 9 or later.
* **Engine tests only (no Android SDK needed):** run `cd core && ../gradlew test`. To write debug images of the synthetic test puzzles, set `PUZZLE_DEBUG_DIR=/some/dir`.
* **CI:** GitHub Actions (`.github/workflows/android.yml`) runs the engine tests and builds a debug APK. You can download the APK from the workflow run's artifacts.

## Limitations / ideas

* It assumes a roughly rectangular grid of similar-sized pieces. Irregular (whimsy) cuts won't map well.
* Large areas of flat color, such as sky, are inherently ambiguous. Their suggestions get low confidence.
* Possible next steps:
  * Remember the outlines of pieces placed during a session, so slots next to them can be matched by shape too (now only the photographed board is used).
  * Rank pieces per slot, not only slots per piece.
