---
feature: queue
watches:
  - packages/ui/src/features/queue/**
  - e2e/player-and-queue.spec.ts
---

# Unified Playback Queue (`@queue`)

## User-Facing Cues
- `QueueList` (`queue-screen`) displays the single unified playback queue (`queue-list`) with episode count and total remaining duration in `queue-header-title`, plus top-right `⋮` overflow menu (`queue-overflow-btn`).
- Rows have zero inline play/menu chrome: clicking a row immediately plays (or pauses if active) and promotes it to the head; each row carries a compact drag handle (`queue-handle-<episodeKey>`) and download/cache status indicator.
- Right-click / long-press opens `queue-context-menu` (`Move to top`, Download, `Remove`, `View details` -> `episode-detail-sheet`); swipe-left removes with inline Undo.

## Selectors (`data-testid`)
- Navigation: `data-testid="nav-rail-queue"`, `data-testid="nav-bar-queue"`.
- Screen & list: `data-testid="queue-screen"`, `data-testid="queue-header-title"`, `data-testid="queue-overflow-btn"`, `data-testid="queue-list"`, `data-testid="queue-empty"`, `data-testid="queue-row-<idx>"`, `data-testid="queue-handle-<episodeKey>"`, `data-testid="queue-cover-placeholder-<episodeKey>"`.
- Overlays & Undo: `data-testid="queue-context-menu"`, `data-testid="episode-detail-sheet"`, `data-testid="inline-undo-<episodeKey>"`, `data-testid="inline-undo-btn-<episodeKey>"`, `data-testid="snackbar"`.

## Shortcuts & Gestures
- Pressing `Q` switches to the Queue tab from anywhere outside editable inputs.
- `Alt+ArrowUp` / `Alt+ArrowDown` on a focused row or drag handle reorders items in the queue.

## Observable Invariants
- Seeded mock host loads 3 queued episodes; clicking a row starts playback in `DesktopPlayerBar` / `MiniPlayer` and reflects the active item cleanly. Artworkless queued episodes reuse their podcast's initial placeholder matching Subscriptions.
- Opening `queue-context-menu` via right-click stays clamped within viewport bounds and supports viewing `episode-detail-sheet` or removing an item with Undo recovery.
- Zero `console.error`, zero `pageerror`, and zero horizontal overflow on desktop and mobile viewports.

## Gotchas
- `QueueList` subscribes only to low-frequency player state so playback position ticks never cause full-list re-renders.

## Source Anchors
- `packages/ui/src/features/queue/QueueList.tsx`
- `packages/ui/src/components/DownloadControls.tsx`
- `e2e/player-and-queue.spec.ts`
