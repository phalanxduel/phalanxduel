---
name: phalanx-ui-design-capture
description: Use when generating, viewing, or iterating on the UI design using the Visual Design Baseline Capture workflow. Explains how AI tools and developers can collaboratively iterate on UX using the deterministic screenshot flow catalog.
---

# UI Design Baseline Capture

The Phalanx Duel repository utilizes an automated visual baseline capture system to enable efficient human-AI collaboration on design tasks.

## Why this exists

When iterating on UI, providing AI tools with just the raw `tsx` and `css` files often leads to blind guesses, since the AI cannot "see" how components render, float, collapse, or interact in various game phases. The Visual Flow Catalog solves this by providing a complete gallery of screenshots for every UI state, modal, and game phase.

## Tools

| Script | Purpose | Output |
|---|---|---|
| `pnpm qa:design-baseline --label [name]` | Uses Playwright to click through every single screen and deterministic gameplay phase, capturing desktop and mobile screenshots. | `artifacts/design-baseline/[name]/manifest.json` and PNGs |
| `pnpm qa:design-catalog --label [name]` | Transforms the raw screenshots into a horizontally scrolling, interactive HTML catalog where variants are stacked vertically. | `artifacts/design-baseline/[name]/catalog.html` and `README.md` |

## How to use this skill

### When the user asks for a UI redesign:
1. **Locate the Baseline:** Check if there is an existing design baseline in `artifacts/design-baseline/`. If one exists (e.g., `artifacts/design-baseline/current-v1/README.md`), read the README to get the exact paths to the UI states the user wants to redesign.
2. **Request Context:** If the baseline does not exist or the user has not provided the screenshots, instruct the user to run the capture scripts (or run them yourself if you have dev servers running) and provide the relevant screenshots from the artifact directory.
3. **Consult Taxonomy:** Read `docs/system/UI_COMPONENT_TAXONOMY.md` to identify the correct semantic `data-component` attributes for the elements you are redesigning. The automation suite relies on these markers.
4. **Iterate:** Propose the TSX/CSS changes, ensuring you preserve or correctly apply the `data-component` taxonomy.
5. **Verify:** Run the capture scripts again with a new label (e.g., `pnpm qa:design-baseline --label iteration-1`) so the user can visually verify the changes in the generated `catalog.html`.

### Note for running the scripts:
The capture script requires the local development servers (`pnpm dev:server` and `pnpm dev:client`) to be running.

## Walkthrough Videos & Cosmetic Verification

When recording walkthrough or promotional videos for UI/cosmetics:
1. **Verify frames visually before publishing:** Extract frames with `ffmpeg` and inspect them directly to catch wrong selections, tiny/unreadable animations (e.g., `.pz-deploy-fly`), or missing card-back art.
2. **Opponent vs. player card backs:** In solo bot matches (`QUICK_START`), the opponent's hand (`OpponentHand`) always uses `default` (`Neon Relay`). Use a 2-player private match when you need to showcase custom card backs on the opponent's hand or contrast two skins (e.g. `klek` on player vs. `khn` on opponent).
3. **Attribution & fan-tribute copy:** Unofficial tribute cosmetics (`khn`, `klek`) must be labeled `"Unofficial fan tribute"` across in-game descriptions (`client/src/cosmetics.ts`), video captions, and release pages.
