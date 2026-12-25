---
name: verify-minipod
description: Feature-map-driven real-browser verification for MiniPod UI in Chromium. MUST use after editing `packages/ui/**` or when investigating MiniPod UI, player, queue, discovery, or theme bugs.
---

# Verify MiniPod UI

Use this workflow **whenever you edit `packages/ui/**`** or investigate a MiniPod UI/layout/interaction bug. Unit tests in jsdom do not catch real browser CSS overflow, Material 3 dynamic token contrast, sticky player bar overlap, or responsive NavRail/NavBar regressions.

## Workflow

1. **Select affected features deterministically** from your diff (combines `watches:` globs, `full_sweep_triggers:`, and the static TS/TSX reverse import graph):
   ```bash
   pnpm verify:select
   # Or inspect blast radius for specific files:
   pnpm verify:select -- --files packages/ui/src/components/DownloadControls.tsx
   ```
2. **Read the matched feature map(s)** in [references/README.md](./references/README.md) and `references/features/<feature>.md` to review selectors, shortcuts, invariants, and known gotchas before changing or verifying UI behavior.
3. **Run real-browser E2E tests** (Chromium against `MockPlatformHost` + `MockPlayerEngine` on `127.0.0.1:4176`, with all external network calls stubbed offline):
   ```bash
   # Scoped to git-changed features:
   pnpm test:e2e:feature -- --changed

   # Single feature:
   pnpm test:e2e:feature -- --feature player

   # Full sweep (required when mode === "full"):
   pnpm test:e2e --project=chromium
   ```
4. **Verify static gates & map freshness**:
   ```bash
   pnpm check:native
   pnpm typecheck
   pnpm test
   ```

## Viewport Matrix

| Preset | Dimensions | Input | Layout Class |
| --- | --- | --- | --- |
| `desktop` | `1280×800` | Mouse/Keyboard | Expanded (`>= 840px`): NavRail + SideSheet + DesktopPlayerBar |
| `mobile` | `390×844` | Touch (`hasTouch: true`) | Compact (`< 840px`): MiniPlayer + 2-tab NavBar + ExpandedPlayer |

## Verification Bar

- `chromium` Playwright project passes 100% with zero live external network traffic.
- Zero `console.error` and zero uncaught `pageerror` events.
- Zero unintentional horizontal overflow (`documentElement.scrollWidth <= window.innerWidth + 1`).
- Both Light and Dark M3 themes (`html[data-theme="light"|"dark"]`) render cleanly.

## Update-on-Change Rule

Whenever you add, rename, or remove a `data-testid`, keyboard shortcut, route, or interaction invariant in `packages/ui/src/**`, **update the corresponding `references/features/<feature>.md` in the same commit** and verify `packages/ui/src/feature-map.freshness.test.ts` passes via `pnpm test`.
