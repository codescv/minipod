---
feature: player
watches:
  - packages/ui/src/features/player/**
  - packages/ui/src/player/**
  - e2e/player-and-queue.spec.ts
---

# Audio Player, Chapters & Sleep Timer (`@player`)

## User-Facing Cues
- Desktop (`>= 840px`) docks `DesktopPlayerBar` (`desktop-player-bar`) along the bottom with cover artwork, episode title, skip-back/play-pause/skip-forward transport, seek slider, mute, speed preset button, sleep timer, and Chapters/Shownotes toggle opening the right `SideSheet` (`desktop-side-sheet`).
- Mobile (`< 840px`) docks a compact `MiniPlayer` (`mini-player`) above `mobile-nav-bar`; tapping it opens the full-height `ExpandedPlayer` (`expanded-player`) `BottomSheet` with seek slider, transport, speed, sleep timer, chapters, and shownotes.
- `SleepTimerSheet` (`sleep-timer-sheet`) offers discrete countdown presets (`15`, `30`, `45`, `60` min), End of Episode, End of Chapter, and Off.

## Selectors (`data-testid`)
- Desktop bar: `data-testid="desktop-player-bar"`, `data-testid="desktop-cover-btn"`, `data-testid="desktop-now-playing-title"`, `data-testid="desktop-skip-back-btn"`, `data-testid="desktop-play-pause-btn"`, `data-testid="desktop-skip-forward-btn"`, `data-testid="desktop-seek-slider"`, `data-testid="desktop-mute-btn"`, `data-testid="desktop-speed-btn"`, `data-testid="desktop-sleep-btn"`, `data-testid="desktop-chapters-btn"`.
- SideSheet & Chapters: `data-testid="desktop-side-sheet"`, `data-testid="sidesheet-tab-chapters"`, `data-testid="sidesheet-tab-shownotes"`, `data-testid="chapters-list"`, `data-testid="chapter-item-<idx>"`, `data-testid="shownotes-content"`.
- Mobile player: `data-testid="mini-player"`, `data-testid="mini-player-play-btn"`, `data-testid="expanded-player"`, `data-testid="expanded-collapse-btn"`, `data-testid="expanded-play-pause-btn"`, `data-testid="expanded-skip-back-btn"`, `data-testid="expanded-skip-forward-btn"`, `data-testid="expanded-seek-slider"`, `data-testid="expanded-speed-btn"`, `data-testid="expanded-sleep-btn"`, `data-testid="expanded-chapters-toggle"`, `data-testid="expanded-shownotes-toggle"`.
- Sleep timer: `data-testid="sleep-timer-sheet"`, `data-testid="sleep-opt-<minutes>"`, `data-testid="sleep-opt-episode"`, `data-testid="sleep-opt-chapter"`, `data-testid="sleep-opt-off"`.

## Shortcuts & Gestures
- `Space` toggles Play/Pause; `J`/`ArrowLeft` skips back; `L`/`ArrowRight` skips forward; `Shift+ArrowLeft/Right` jumps chapters; `[` / `]` cycles speed presets; `M` toggles mute.

## Observable Invariants
- Playing a seeded episode updates `desktop-now-playing-title` (desktop) or shows `mini-player` (mobile), cycles playback speed cleanly via `desktop-speed-btn` / `]`, opens `desktop-side-sheet` with clean chapter rows (timestamp + title, no internal source tags like `PSC`/`PI_JSON`) & sanitized shownotes, and activates/clears `sleep-timer-sheet`.
- Zero `console.error`, zero `pageerror`, and zero horizontal overflow on desktop and mobile players.

## Gotchas
- `MiniPlayer` only mounts on compact viewports (`< 840px`) when an episode is loaded in `PlayerEngine`.
- `MockPlayerEngine` ticks playback purely in memory without fetching remote enclosure audio URLs.

## Source Anchors
- `packages/ui/src/features/player/DesktopPlayerBar.tsx`
- `packages/ui/src/features/player/MiniPlayer.tsx`
- `packages/ui/src/features/player/ExpandedPlayer.tsx`
- `packages/ui/src/features/player/ChaptersPanel.tsx`
- `packages/ui/src/features/player/SleepTimerSheet.tsx`
- `e2e/player-and-queue.spec.ts`
