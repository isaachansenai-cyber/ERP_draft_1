# ADR 0051: The assistant as a corner launcher and side panel

**Status:** accepted (2026-11-30, operator direction, modelled on a Salesforce-style chat launcher)

- "Ask the ERP" (ADR 0050) is no longer a navigation tab or a `#/assistant` page. A pill-shaped **Ask the ERP** button sits in the bottom-right corner of every screen for managers and the owner (the same rule as the managers-only screens); employees never see it.
- A small greeting bubble above the button invites a first question. It is dismissed with its × or by opening the panel, and stays dismissed for the browser tab.
- The button opens a chat panel that **overlays** the right third of the page (`lg:w-1/3`, at least 24rem). Below 1024px (the 820px shop tablets) it covers the full width. The panel stays open, with its conversation, while moving between screens. **Esc** or × closes it and returns focus to the button.
- Input: one rounded question box with a round send button inside it, and a small centered note underneath that the assistant is an AI, can make mistakes and only reads data the user may see. There is no voice input.
- Both elements are hidden when printing (`data-print="hide"`), so label sheets print unchanged. Pages for managers get extra bottom padding so the button never hides the end of a page.
- Behaviour, permissions and storage are unchanged from ADR 0050. Tests: `tests/e2e/assistant.spec.ts` (every screen, right third, stays open across screens, Esc, tablet full width, errors, employees).
