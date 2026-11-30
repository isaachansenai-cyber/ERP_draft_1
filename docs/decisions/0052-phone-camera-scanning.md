# ADR 0052: Phone camera scanning of item labels

**Status:** accepted (2026-11-30, operator direction; CLAUDE.md D15 replaces the PRD's deferral of camera scanning)

- **Scope.** Staff can scan the Code 128 item labels with a phone camera:
  - on the **POS**, for everyone with POS access;
  - in **receiving and stock counts**, for managers (roles unchanged).
  - The POS order flow must also work on a phone.
  - Typing a code and keyboard-wedge scanners keep working.
- **Scan, then confirm.** Every scan opens a confirm step (item details + quantity, Add/Cancel). Nothing is added without it. Codes that can't be used (unknown, an ingredient at the POS, switched off) get an explanation and "Scan again". Quantities are validated and returned as text.
- **Decoding on the device; nothing stored or sent.**
  - Engine: the browser's `BarcodeDetector` where it reads Code 128 (e.g. Chrome on Android), else `@zxing/library` 0.23.0 (e.g. Safari on iPhone). The library is a separate chunk loaded only when the camera opens.
  - zxing alone misses narrow bars once the image is slightly blurred. A second attempt on a locally binarized image (each pixel against the midpoint of its row neighbours) reads them. The Code 128 check digit keeps either attempt from returning a wrong code.
  - Measured on synthetic labels: every one of the 47 labels; bars from about 2–6 px; blur; contrast down to 90/170; noise of ±25; nothing returned for blank or noise-only images (`tests/unit/scanner.test.ts`).
- **Camera hygiene.**
  - Rear camera, video only.
  - The camera stops when the scanner closes, on Esc, when the screen changes, and when the page is hidden (phone locked or app switched). A stream that arrives after the scanner closed is stopped at once.
  - The same label kept in view scans once, also after the confirm step.
  - A flashlight button appears only when the camera has a light.
  - Blocked, missing, busy or unsupported cameras, and non-https pages, show what to do instead (type the code).
- **Built in five sessions:**
  1. Scanner foundation (this ADR's code, no visible change yet).
  2. POS scan-then-confirm.
  3. Phone-friendly POS layout.
  4. Receiving and stock counts.
  5. Real-phone checklist, docs and pull request.
- **POS (session 2).**
  - "Scan with camera" sits next to the code box.
  - `src/lib/posScan.ts` decides the outcome with the menu buttons' rules: a sellable dish or retail item opens the confirm step (price, available now, the limiting ingredient, how many are already in the order). An ingredient, unknown code, switched-off item, item with no price or item sold out right now is explained instead.
  - Confirming adds the quantity to the unsent draft; the order is accepted as before, and the server still checks stock and prices.
  - Esc closes the confirm step first, then the camera; focus returns to the code box.
- **Phones (session 3).** Below 640 px, so tablets and desktops are unchanged:
  - the title bar shows the company name and a **Menu** button; location, account and the screen links open from it, and close on choosing a screen or on Esc;
  - the POS cart is a full-screen sheet ("← Back to menu") opened from a sticky bottom bar with the item count and estimated total;
  - accepting an order closes the sheet and scrolls to the accepted order and payment step;
  - the corner assistant button moves above the bottom bar;
  - measured at 390 × 844: no sideways scrolling and no control under 44 px.
- **Receiving and stock counts (session 4).** Managers only, as before. "Scan with camera" sits on the receive-delivery form, a draft stock count and the opening count.
  - A scan finds the ingredient's line(s) on that form. When an item has several (lots or conditions in a count), the confirm step asks which one, showing what each already holds.
  - The confirmed quantity is **added** to what is entered (several cases or shelves accumulate), using exact decimal arithmetic (`decimal.js`); the field can still be edited by hand.
  - Units follow the form: packs when receiving (the form's unit), base units in counts.
  - Explained instead of filled: a dish label, an item not on this purchase order or count, an unknown code, or a field that holds text that is not a number.
  - Use-by dates, lots and costs are still typed on the form; the confirm step reminds when a use-by date is required.
  - Focus returns to the last line filled. Nothing is posted by scanning.
  - Operator default (session 4): add rather than replace; receive in packs.
- **Handover (session 5).**
  - The scanner states on screen that the picture is read on the device only and nothing is recorded, stored or sent.
  - axe (WCAG 2.1 A/AA) finds no serious or critical issue on the camera screen, the POS confirm step or the count confirm step with its line picker (real Chromium, phone size, fake camera).
  - Real-phone checklist: `docs/ops/phone-scanning-checklist.md`, for one iPhone (Safari) and one Android phone (Chrome).
- **Fix after the first phone test (2026-11-30).** On an iPhone, labels read only when held farther away, and then sometimes as the neighbouring label on the sheet (a dish read as an ingredient and vice versa). Causes:
  1. the whole camera frame was read, so whichever barcode the reader found first won;
  2. one frame was enough to accept a code;
  3. the "hand's width" guidance was too close for iPhone cameras to focus.

  Changes:
  - **Only the guide box is read.** `guideRegionInFrame` maps the on-screen box through `object-fit: cover` to camera pixels, plus a 10 % margin. zxing decodes only that crop; the built-in detector's results are filtered to the barcode centred in the box, nearest its centre, and with no box it never guesses between several.
  - **A code must read the same on two consecutive frames** (`createSteadyRead`, within 1.5 s); a glimpse of another label resets it.
  - **Guidance:** "Hold one label inside the box, about 20 cm (8 in) away. Cover or fold away labels next to it." The box is narrower (60 % of the width) so it fits one label at that distance. The camera now asks for 1920 × 1080 and continuous autofocus where supported.
  - **Tests:** `tests/unit/scanner-region.test.ts`, with a dish and an ingredient label side by side where only the boxed one reads (whole-frame reading picks either). A component test checks that alternating reads are never reported. The fake-camera browser tests now show neighbouring labels of the other kind at the frame edges, which must never be read.
  - **Real Chromium:** 10 of 10 opens read the centre label (FG-003) and never its neighbours (ING-001, ING-006), at 1180 px and 390 px, in about 0.3 s each.
- **Known limits.**
  - Not yet tried on a physical phone: automated tests use Chromium's simulated camera and synthetic labels.
  - Safari on iPhone has no built-in barcode detector and usually no flashlight control in the browser, so iPhones always use zxing and show no light button. Vibration on a scan works on Android only.
  - A label far from the camera (bars under about 2 px in the decoded frame), one not fully inside the box, or one under strong glare will not read; staff adjust or type the code.
- **Tests.**
  - `tests/unit/scanner.test.ts`: decoder, camera errors, repeat guard.
  - `tests/unit/camera-scanner.test.tsx`: component lifecycle with a fake camera, and the confirm step.
  - `scripts/test/make-barcode-video.mjs` writes a label video for Chromium's fake camera. Session 1 used it to check the full pipeline in real Chromium (FG-003 read in about 0.25 s through zxing).
  - `tests/unit/pos-scan.test.ts`: POS scan outcomes.
  - `tests/unit/form-scan.test.ts`: line matching, explanations and exact adding.
  - `tests/e2e/manager-camera.spec.ts`: with the ING-007 label, receive 2 packs by scan (stock rises by 2 packs), and a count where 1.25 + 0.5 scans add up to 1.75 on the chosen line without posting.
  - `tests/e2e/pos-phone.spec.ts`: the phone order flow from Menu to recorded payment, with axe, 44 px and sideways-scroll checks; the discount approval in the cart; the assistant button above the bar.
  - `tests/e2e/pos-camera.spec.ts` and `pos-camera-ingredient.spec.ts`: Chromium's fake camera plays an FG-001 or ING-001 label (one label per file, because browser launch options apply per file). Covers scan → confirm 2 → close → accept, with the order line checked in the database; Cancel/Esc adds nothing; an ingredient is explained and nothing is added.
