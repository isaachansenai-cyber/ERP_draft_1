# Real-phone check: camera scanning and the phone POS

Automated tests cover the scanner with a simulated camera in Chromium, and the
decoder with synthetic labels (ADR 0052). They cannot prove how a real phone's
camera, browser and lighting behave. Run this once on **one iPhone (Safari)**
and **one Android phone (Chrome)** before relying on camera scanning, and
again after any change to the scanner.

Takes about 20 minutes per phone. Record each result in the table at the end.

## Before you start

- Open the staff app at its normal **https** address. The camera does not work
  over plain http.
- Print a few labels from **Labels**: at least one dish (FG-001), one retail sauce
  (RET-001, if it is on the menu) and two ingredients (ING-001, ING-007). Normal
  office paper is fine.
- Have three demo logins at one location: an employee, that location's manager,
  and the owner.

## 1. Phone layout (employee)

| # | Do | Expect |
|---|---|---|
| 1.1 | Sign in as the employee. | The title bar shows the company name and a **Menu** button; no sideways scrolling. |
| 1.2 | Tap **Menu**, then **POS**. | Location, your name and role, **Sign out** and the screen links appear; choosing POS closes the menu. |
| 1.3 | Tap two different dishes. | The bottom bar shows "2 items · $… (estimate)". |
| 1.4 | Tap **View order**. | The cart fills the screen with **← Back to menu**; every field is reachable with the thumb. |
| 1.5 | Accept the order and record the payment. | The cart closes; the accepted order and the payment step show; the balance reaches $0.00. |

## 2. POS camera scanning (employee)

| # | Do | Expect |
|---|---|---|
| 2.1 | Tap **Scan with camera**. | The phone asks for the camera **once**; allow it. The camera fills the screen with an amber box and the line "Nothing is recorded, stored or sent". |
| 2.2 | Hold the FG-001 label in the box, about 20 cm (8 in) away, on the printed sheet with its neighbours visible around it. | Within about a second the phone vibrates (Android) and the confirm step shows **that** dish, price and "available now", never a neighbouring label. Repeat with three different labels on the sheet. |
| 2.3 | Tap **+** once, then **Add to order**. | The confirm step closes; the camera stays open. Keeping the same label in view does **not** open it again. |
| 2.4 | Show the ING-001 label. | "Ingredient — not sellable … Nothing was added." with **Scan again**. |
| 2.5 | In a dim spot, tap **Light on** (if shown). | The flashlight turns on; scanning still works. (iPhones usually do not offer the light in the browser: no button is expected there.) |
| 2.6 | Tap **Close camera**. | The camera closes; the phone's camera-in-use indicator turns off; the cart shows 2 × FG-001. |
| 2.7 | Open the camera again and lock the phone for 5 s, then unlock. | The scanner has closed and the camera indicator is off. |
| 2.8 | In the browser's site settings, block the camera, then tap **Scan with camera**. | "Camera access was blocked … type the item code instead." Typing FG-002 in the code box still adds it. Re-allow the camera afterwards. |

## 3. Manager screens

| # | Do | Expect |
|---|---|---|
| 3.1 | Sign in as the manager on the phone. | The **Ask the ERP** button sits above the POS bottom bar, never on top of it. |
| 3.2 | Purchasing → a submitted PO with ING-007 → **Receive…** → **Scan with camera** → show ING-007. | The confirm step shows the pack size and packs still open. Enter 1 → **Add**, close the camera. "Packs received" shows 1 and has the cursor. |
| 3.3 | Show a label that is not on that PO (ING-001). | "Not on this purchase order"; nothing is filled in. |
| 3.4 | Inventory → Counts → start a count for ING-001 → **Scan with camera** twice, adding 500 then 250. | If there are several lots, the confirm step asks which line. The chosen line shows 750. Nothing is posted until **Post count**. |

## 4. Results

| Check | iPhone (model, iOS, Safari) | Android (model, version, Chrome) | Notes |
|---|---|---|---|
| 1 Phone layout | | | |
| 2 POS scanning | | | |
| 3 Manager screens | | | |
| Time to read a label (typical) | | | |

If a label will not read: keep it about 20 cm away with only that label inside the amber
box (the box is the only part read), hold still for a moment, avoid glare on glossy paper,
and try the light. If the picture looks blurry, move back a little: many iPhones cannot
focus closer than about 15-20 cm in the browser. A label that still will not read
can always be typed. Report the phone model, browser version and what was on screen.
