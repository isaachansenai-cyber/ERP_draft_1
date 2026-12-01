# ADR 0053: Reading the printed labels on phones (quiet zone, backup read, diagnostics)

**Status:** accepted (2026-12-01, operator direction after a second phone test)

- **Problem.** After ADR 0052's guide-box fix, the operator's iPhone opened the camera and showed the box, but read nothing at all.
- **Cause found: the labels' white margin was too narrow.**
  - Code 128 needs about 10 bar widths of white on each side (the quiet zone).
  - The Labels screen drew the bars with no margin of their own, so the card's 8 px padding (about 4 bar widths) was all there was, then the card's border line, which is solid black in print.
  - zxing rejects a barcode with anything dark within 5.5 bar widths of its ends. Sharp pictures of the printed labels therefore never decoded; slightly blurred ones sometimes did, because blur washed the thin border out.
  - Measured on simulated portrait phone frames: 0 of 12 frames read as printed, against 12 of 12 with a proper margin.
  - The browser tests drew labels with a 12-bar-width margin and no border, so they could not catch it.
- **Fix 1: labels.**
  - Each barcode now carries its own 10-bar-width white margin (`margin: 20` at 2 px bars) on a white background, so a border can never sit inside it.
  - The barcode scales down to fit its card instead of overflowing it.
  - The print sheet is 3 across (bars about 0.45 mm wide), not 4.
  - **Labels printed before this change should be reprinted.** They still scan, thanks to fix 2.
- **Fix 2: decoder tolerance (`src/lib/scanner/decode.ts`).**
  - Rows are averaged vertically before binarizing, so sensor grain in dim light is not read as bars.
  - If the normal attempts fail, an edge pass groups the dark marks along the busiest rows into barcode-sized clusters (bars are never more than 4 bar widths apart, so a wider gap is another label). It then retries with up to three marks at either end treated as white, using a local and a per-row black-and-white version.
  - A wrong cut just fails to decode, and the check digit keeps any cut from producing a wrong code.
  - Old-style labels (margin as narrow as 2 bar widths, thin or thick border, the next label's bars beyond the border, slight blur, dim and grainy light, 30–40 cm) all read on every frame in the simulation (`tests/unit/scanner-printed-labels.test.ts`).
- **Fix 3: backup read for the guide box (`src/lib/scanner/frameDecoder.ts`).**
  - If the guide box finds nothing, every third such frame reads two thin strips through the centre of the picture (one across, one up and down).
  - A read there counts only within 12% of the shorter side from the centre.
  - The centre is the same point whichever way a phone reports the picture's orientation. Scanning therefore still works if the guide box maps to the wrong area on some phone (not confirmed on the operator's iPhone; the diagnostics below will show it), and the neighbouring labels stay outside the strips.
  - The native `BarcodeDetector` path applies the same centre rule to what it finds outside the box.
- **Guidance.** "about 25–30 cm (10–12 in) away, and keep still for a moment". Many iPhones cannot focus the main camera closer than about 15–20 cm in a browser.
- **Fix 4: diagnostics.**
  - With `scandebug=1` in the address (for example `#/pos?scandebug=1`), the scanner shows: the engine; the picture size the phone reports; the size shown on screen; the area read; per-frame path, time and raw read; frame, read and scan counts; and a small live preview of the area read.
  - Shown on screen only; nothing is stored or sent.
- **Tests.**
  - Unit tests for the old-style labels, all 47 IDs, the centre strips and backup schedule, and the diagnostics overlay.
  - `tests/e2e/pos-camera-phone.spec.ts`: a 390 × 844 phone with a portrait camera and an old-style label between two others.
  - `tests/e2e/staff-planning.spec.ts`: the label margin and fit on screen, phone and print.
  - `scripts/test/make-barcode-video.mjs` can now draw portrait frames, narrow margins, border lines and labels above and below.
