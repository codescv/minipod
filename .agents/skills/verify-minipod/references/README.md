---
full_sweep_triggers:
  - packages/core/src/**
  - packages/ui/src/app/Shell.tsx
  - packages/ui/src/app/routes.ts
  - packages/ui/src/app/App.tsx
  - packages/ui/src/app/back.ts
  - packages/ui/src/theme/**
  - packages/ui/src/stores/**
  - packages/ui/src/hooks/useMediaQuery.ts
  - packages/ui/src/i18n/**
  - packages/ui/src/host/**
  - packages/ui/dev/**
  - packages/ui/package.json
  - packages/ui/vite.config.ts
  - playwright.config.ts
  - e2e/helpers/**
  - pnpm-lock.yaml
---

# MiniPod UI Feature Map Index

Master index for `scripts/select-features.mjs` and `pnpm test:e2e:feature`. Any change matching `full_sweep_triggers` forces `mode: "full"` (all 5 features). Changes to shared UI primitives and hooks (e.g. `components/DownloadControls.tsx`, `hooks/useRowGestures.ts`) are traced upward via the static TS/TSX reverse import graph under `packages/ui/src/`.

## Features

| Feature | E2E Tag | Map | Scope |
| --- | --- | --- | --- |
| `subscriptions-and-library` | `@subscriptions-and-library` | [subscriptions-and-library.md](./features/subscriptions-and-library.md) | Home cover grid, Latest Episodes timeline, Podcast Detail filters, Downloads |
| `discovery-and-add` | `@discovery-and-add` | [discovery-and-add.md](./features/discovery-and-add.md) | Unified Add/Search box, source chips, Top Charts, Feed Preview, OPML & Local Folder |
| `player` | `@player` | [player.md](./features/player.md) | DesktopPlayerBar, MiniPlayer, ExpandedPlayer, Chapters/Shownotes, Sleep Timer |
| `queue` | `@queue` | [queue.md](./features/queue.md) | Unified playback queue, tap-to-play, drag reorder, swipe-left remove with Undo |
| `settings-and-sync` | `@settings-and-sync` | [settings-and-sync.md](./features/settings-and-sync.md) | 9-row Settings, Cloud Sync setup, Agent Feedback, Update banner, Light & Dark M3 themes |

## Dev Harness Quick URLs (`packages/ui/dev/main.tsx`)

- `/` — launches against `MockPlatformHost` + `MockPlayerEngine` (`autoTick: true`) with 3 seeded podcasts and a 3-episode queue
- `/?add=<url>` — jumps straight into unified Add/Search with pre-filled URL/query
- Theme switches live via browser `prefers-color-scheme` (`light` / `dark`)
