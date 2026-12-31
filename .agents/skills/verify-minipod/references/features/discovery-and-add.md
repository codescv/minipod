---
feature: discovery-and-add
watches:
  - packages/ui/src/features/add/**
  - e2e/subscriptions-and-discovery.spec.ts
---

# Discovery, Search & Feed Preview (`@discovery-and-add`)

## User-Facing Cues
- Opened via `nav-rail-add-fab` (desktop), `subs-add-fab` (mobile), or keyboard shortcut `/`.
- Unified input (`add-search-input`) accepts podcast keywords, RSS/Atom URLs, website URLs, Apple links, and `itpc://` / `pcast://` / `feed://` schemes.
- When input is empty, `TopCharts` (`top-charts-section`) displays country-selectable chart rankings; typing a query shows federated source filter chips (`All`, `Apple`, `PodcastIndex`, `fyyd`, `gpodder`) and matching results.
- Clicking a search or chart item opens `FeedPreview` (`feed-preview-screen`) for unsubscribed episode inspection/playback and one-tap subscription, or inline HTTP 401 Basic Auth / multi-feed choice cards.

## Selectors (`data-testid`)
- Entry & header: `data-testid="nav-rail-add-fab"`, `data-testid="add-search-screen"`, `data-testid="add-back-btn"`, `data-testid="add-search-input"`, `data-testid="add-clear-btn"`, `data-testid="add-overflow-btn"`, `data-testid="add-open-url-btn"`.
- Federated search & Top Charts: `data-testid="source-chip-<id>"`, `data-testid="add-web-search-xiaoyuzhou"`, `data-testid="add-web-search-ximalaya"`, `data-testid="add-results-list"`, `data-testid="search-result-<idx>"`, `data-testid="search-result-source-<idx>"`, `data-testid="top-charts-section"`, `data-testid="top-charts-country-select"`, `data-testid="top-charts-list"`, `data-testid="top-chart-item-<idx>"`.
- Feed Preview: `data-testid="feed-preview-screen"`, `data-testid="preview-back-btn"`, `data-testid="preview-subscribe-btn"`, `data-testid="preview-subscribe-error"`, `data-testid="preview-choice-error"`, `data-testid="preview-load-error"`, `data-testid="preview-episode-list"`, `data-testid="preview-ep-row-<idx>"`, `data-testid="preview-auth-form"`, `data-testid="preview-auth-error"`, `data-testid="preview-choices-card"`.
- Dialogs: `data-testid="opml-import-dialog"`, `data-testid="opml-xml-textarea"`, `data-testid="opml-parse-btn"`, `data-testid="opml-confirm-import-btn"`, `data-testid="opml-error"`, `data-testid="local-folder-dialog"`, `data-testid="local-folder-submit-btn"`, `data-testid="local-folder-error"`, `data-testid="rsshub-dialog"`, `data-testid="rsshub-url-input"`, `data-testid="rsshub-cancel-btn"`, `data-testid="rsshub-save-btn"`, `data-testid="rsshub-error"`.

## Shortcuts & Gestures
- Pressing `/` anywhere outside editable fields opens `AddSearch`; `Escape` unwinds dialogs and navigates back, but is ignored while an IME composition session is active.

## Observable Invariants
- Empty input displays `top-charts-list` backed strictly by `MockPlatformHost` (zero live Apple/RSS network calls), and `top-charts-country-select` uses a unified flat SVG chevron (`.m-select__chevron`) with generous right padding and zero horizontal overflow across light/dark and desktop/mobile viewports.
- Typing a query filters `add-results-list` across source chips; selecting a result opens `feed-preview-screen` with episodes and a working `preview-subscribe-btn`.
- Selected source filter chips use tonal secondary-container fills, external web search buttons (`add-web-search-*`) use outlined buttons, and read-only result source badges (`search-result-source-*`) use neutral surface styling with canonical source labels matching the filter bar.
- Pressing `Escape` during IME composition inside `local-folder-dialog` or `rsshub-dialog` keeps the dialog open and preserves form input.
- Same-frame rapid double clicks on `preview-subscribe-btn`, `local-folder-submit-btn`, `opml-parse-btn`, `opml-confirm-import-btn`, and `rsshub-save-btn` are blocked synchronously via ref locks so only one backend request fires.
- Backend errors during subscribe, local folder add, OPML parse/import, or RSSHub instance save exit loading state immediately, roll back optimistic settings updates on failure, emit zero unhandled rejections, render inline `role="alert"` banners (`preview-subscribe-error`, `local-folder-error`, `opml-error`, `rsshub-error`) plus error snackbars, and allow immediate retry.
- Right-clicking or dragging out from inside any `Dialog` or `BottomSheet` onto `.m-scrim` never dismisses it; only a primary-button press-and-release directly on the scrim closes the overlay.
- Zero `console.error`, zero `pageerror`, and zero horizontal overflow across `AddSearch`, `TopCharts`, and `FeedPreview`.

## Gotchas
- `add-open-url-btn` appears only when `add-search-input` looks like a URL or podcast scheme.
- In E2E tests, all non-loopback network requests are intercepted by `e2e/helpers/minipod.ts`.

## Source Anchors
- `packages/ui/src/features/add/AddSearch.tsx`
- `packages/ui/src/features/add/TopCharts.tsx`
- `packages/ui/src/features/add/FeedPreview.tsx`
- `packages/ui/src/features/add/OpmlImport.tsx`
- `packages/ui/src/features/add/LocalFolderDialog.tsx`
- `e2e/subscriptions-and-discovery.spec.ts`
