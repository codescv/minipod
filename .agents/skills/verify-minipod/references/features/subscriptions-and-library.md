---
feature: subscriptions-and-library
watches:
  - packages/ui/src/features/subscriptions/**
  - packages/ui/src/components/DownloadControls.tsx
  - packages/ui/src/hooks/useDownloadedCount.ts
  - packages/ui/src/hooks/useEpisodeDownloadStatus.ts
  - packages/ui/src/hooks/useProgressiveLimit.ts
  - e2e/subscriptions-and-discovery.spec.ts
---

# Subscriptions, Podcast Detail & Downloads (`@subscriptions-and-library`)

## User-Facing Cues
- Home screen (`SubscriptionsGrid`) shows a responsive multi-column cover grid (`subs-grid`, zero unread badges, collapsible after 2 rows) above the `Latest Episodes` timeline (`subs-timeline-section`) across all subscribed feeds.
- Selecting any podcast cover opens `PodcastDetail` (`podcast-detail-screen`) with cover hero, expandable description, 3 filter chips (`All` / `Unplayed` / `Downloaded`), sort toggle, and optional RFC 5005 *Load older episodes*.
- When `>= 1` episode is downloaded, the header action (`subs-manage-downloads`) opens `DownloadsPage` (`downloads-screen`) with single-episode delete and `Delete all`.

## Selectors (`data-testid`)
- Shell nav: `data-testid="app-shell"`, `data-testid="desktop-nav-rail"`, `data-testid="mobile-nav-bar"`, `data-testid="nav-rail-subscriptions"`, `data-testid="nav-bar-subscriptions"`.
- Subscriptions & timeline: `data-testid="subscriptions-screen"`, `data-testid="subs-grid"`, `data-testid="feed-tile-<feedKey>"`, `data-testid="subs-copy-url-<feedKey>"`, `data-testid="subs-unsubscribe-<feedKey>"`, `data-testid="subs-expand-toggle"`, `data-testid="subs-refresh-btn"`, `data-testid="subs-manage-downloads"`, `data-testid="subs-settings-btn"`, `data-testid="subs-add-fab"`, `data-testid="subs-timeline-section"`, `data-testid="subs-timeline-count"`, `data-testid="subs-mark-all-played-btn"`, `data-testid="subs-timeline-list"`, `data-testid="episode-row-<episodeKey>"`, `data-testid="subs-context-menu"`.
- Podcast Detail: `data-testid="podcast-detail-screen"`, `data-testid="detail-back-btn"`, `data-testid="detail-overflow-btn"`, `data-testid="detail-menu-credentials"`, `data-testid="detail-menu-copy-url"`, `data-testid="detail-menu-unsubscribe"`, `data-testid="detail-credentials-dialog"`, `data-testid="detail-credentials-username-input"`, `data-testid="detail-credentials-password-input"`, `data-testid="detail-credentials-cancel-btn"`, `data-testid="detail-credentials-save-btn"`, `data-testid="detail-credentials-error"`, `data-testid="filter-chip-all"`, `data-testid="filter-chip-unplayed"`, `data-testid="filter-chip-downloaded"`, `data-testid="detail-sort-order-btn"`, `data-testid="detail-episode-list"`, `data-testid="detail-load-older-btn"`.
- Downloads: `data-testid="downloads-screen"`, `data-testid="downloads-back-btn"`, `data-testid="downloads-count"`, `data-testid="downloads-delete-all-btn"`, `data-testid="downloads-list"`.

## Shortcuts & Gestures
- Clicking an `EpisodeRow` starts playback immediately; right-click or long-press (450ms) opens `data-testid="ep-context-menu"` and `data-testid="episode-detail-sheet"`.
- Swipe-right on a feed/timeline row dismisses/marks played with inline Undo (`data-testid="inline-undo-<episodeKey>"`).

## Observable Invariants
- Home screen renders all seeded subscribed podcasts and timeline items on desktop (`1280×800`) and mobile (`390×844`) with zero `console.error`, zero `pageerror`, zero horizontal overflow, and comfortable horizontal breathing room inside `desktop-nav-rail` labels.
- On desktop (`>= 840px`), `subs-settings-btn` is hidden because `nav-rail-settings` is permanently visible in `desktop-nav-rail`, while `subs-mark-all-played-btn` shows a `doneAll` icon with text label; on mobile (`< 840px`), `subs-settings-btn` stays accessible in the appbar and `subs-mark-all-played-btn` uses a compact `doneAll` icon button. `subs-manage-downloads` uses an outlined download-tray icon matching `subs-refresh-btn`.
- Artworkless podcasts reuse their podcast initial placeholder consistently across Subscriptions grid tiles, `Latest episodes`, `PodcastDetail`, `DownloadsPage`, and `EpisodeDetailSheet` (showing the generic microphone icon only when idle or without a podcast title).
- Copying a feed URL (`detail-menu-copy-url` / `subs-copy-url-<feedKey>`) falls back to `document.execCommand('copy')` when the Async Clipboard API is unavailable or rejected, and displays an error snackbar rather than a false success toast if both paths fail.
- Filtering `PodcastDetail` across `All`, `Unplayed`, and `Downloaded` updates `detail-episode-list` deterministically without dropping the active feed header, using a monotonic reload sequence and active feed/filter validation so delayed stale queries never overwrite the selected filter view.
- Saving feed credentials (`detail-credentials-save-btn`) uses a synchronous ref lock + disabled state so same-frame double clicks submit and refresh strictly once, keeping the dialog open with a redacted inline alert (`detail-credentials-error`) + error snackbar on save failure and an error snackbar on refresh failure.
- Loading older archive episodes (`detail-load-older-btn`) and unsubscribing (`detail-menu-unsubscribe` / `subs-unsubscribe-<feedKey>`) use synchronous ref locks + disabled states so same-frame double clicks issue strictly one request, catch backend failures without unhandled rejections, show redacted error snackbars (with localized fallbacks), and unlock cleanly for retry.
- Opening `DownloadsPage` shows downloaded episodes, guards `downloads-delete-all-btn` (and per-item delete) with synchronous ref locks + disabled state so same-frame double clicks trigger strictly one delete per episode with `Promise.allSettled` partial-failure recovery and redacted error snackbars, and returns cleanly via `detail-back-btn` / `downloads-back-btn`.

## Gotchas
- `Latest Episodes` excludes played, in-progress/playing, and already-queued episodes by design.
- `MockPlatformHost` seeds 3 subscribed podcasts (`Syntax & Signal`, `内核茶话会`, `Minimalist Design Radio`) and 2 pre-downloaded episodes.

## Source Anchors
- `packages/ui/src/features/subscriptions/SubscriptionsGrid.tsx`
- `packages/ui/src/features/subscriptions/PodcastDetail.tsx`
- `packages/ui/src/features/subscriptions/EpisodeRow.tsx`
- `packages/ui/src/features/subscriptions/DownloadsPage.tsx`
- `e2e/subscriptions-and-discovery.spec.ts`
