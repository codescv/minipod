---
feature: settings-and-sync
watches:
  - packages/ui/src/features/settings/**
  - packages/ui/src/features/updater/**
  - packages/ui/src/lib/web-ota.ts
  - e2e/settings-and-themes.spec.ts
---

# Settings, Cloud Sync & Themes (`@settings-and-sync`)

## User-Facing Cues
- `SettingsPage` (`settings-screen`) maintains a minimalist 9-row layout across 4 sections: Cloud sync (Sync status + Sync now, Sync provider, Wi-Fi only switch, Device name), Subscriptions (Import OPML, Export OPML, Background refresh interval), General (UI Language), and About (version badge, Agent Feedback, Check for updates).
- Clicking `settings-row-provider` opens `CloudSyncSetup` (`cloud-sync-screen`) displaying platform-supported zero-cost providers (`Off`, Cloud Folder, Google Drive, WebDAV, GitHub Gist).
- Material 3 dynamic tokens respond live to OS `prefers-color-scheme` (`html[data-theme="light"|"dark"]`), promoting charcoal Tone 12 surfaces in dark mode.

## Selectors (`data-testid`)
- Nav & root: `data-testid="nav-rail-settings"`, `data-testid="settings-screen"`.
- Settings rows & controls: `data-testid="settings-row-sync-status"`, `data-testid="settings-sync-status-text"`, `data-testid="settings-sync-now-btn"`, `data-testid="settings-row-provider"`, `data-testid="settings-provider-value"`, `data-testid="settings-row-wifi-only"`, `data-testid="settings-switch-wifi-only"`, `data-testid="settings-row-device-name"`, `data-testid="settings-row-import-opml"`, `data-testid="settings-row-export-opml"`, `data-testid="settings-row-refresh"`, `data-testid="settings-refresh-select"`, `data-testid="settings-row-language"`, `data-testid="settings-language-select"`, `data-testid="settings-row-about"`, `data-testid="settings-version-badge"`, `data-testid="settings-feedback-btn"`, `data-testid="settings-update-btn"`, `data-testid="ota-pending-note"`.
- Dialogs & Cloud Sync: `data-testid="settings-device-dialog"`, `data-testid="settings-device-input"`, `data-testid="settings-device-save-btn"`, `data-testid="settings-about-dialog"`, `data-testid="settings-feedback-dialog"`, `data-testid="settings-feedback-email-input"`, `data-testid="settings-feedback-title-input"`, `data-testid="settings-feedback-message-input"`, `data-testid="settings-feedback-subject-preview"`, `data-testid="settings-feedback-cancel-btn"`, `data-testid="settings-feedback-send-btn"`, `data-testid="cloud-sync-screen"`, `data-testid="sync-back-btn"`, `data-testid="sync-setup-error"`, `data-testid="sync-card-off"`, `data-testid="sync-card-cloud-folder"`, `data-testid="sync-local-folder-save-btn"`, `data-testid="sync-card-drive"`, `data-testid="sync-drive-signin-btn"`, `data-testid="sync-card-webdav"`, `data-testid="sync-webdav-save-btn"`, `data-testid="sync-card-gist"`, `data-testid="sync-gist-save-btn"`, `data-testid="update-banner"`.

## Shortcuts & Gestures
- `Escape` dismisses open dialogs (`settings-device-dialog`, `settings-about-dialog`, `settings-feedback-dialog`) and backs out of `cloud-sync-screen`.

## Observable Invariants
- Strictly 9 `[data-settings-row]` rows render in `SettingsPage`; toggling `settings-switch-wifi-only`, editing device name, opening `cloud-sync-screen`, and opening `settings-feedback-dialog` work cleanly without errors.
- Switching `colorScheme` between `light` and `dark` live-updates `html[data-theme]` (`light` ↔ `dark`) and CSS custom properties (`--md-sys-color-surface`, `--md-sys-color-on-surface`) with zero horizontal overflow.
- Same-frame rapid clicks on Cloud Sync save/disconnect/reset/sync buttons, Settings OPML export (`settings-row-export-opml`), device name save (`settings-device-save-btn`), Settings sync now (`settings-sync-now-btn`), and Agent Feedback send (`settings-feedback-send-btn`) are blocked synchronously via ref locks so only one backend action runs at a time, and failures surface cleanly via `sync-setup-error` and/or error snackbar.
- Settings selects (`settings-refresh-select`, `settings-language-select`) remove native browser arrows in favor of a unified flat SVG chevron (`.m-select__chevron`) with generous right padding and matching column widths across light/dark and desktop/mobile layouts.
- Clickable settings rows (`settings-row-provider`, `settings-row-device-name`, `settings-row-import-opml`, `settings-row-export-opml`) render a consistent 20px vector `chevronRight` icon (`.m-settings-row__chevron`) with readable contrast in both light and dark themes.

## Gotchas
- `AppRuntime` schedules a silent startup GitHub Releases check after 50ms; E2E helpers stub `api.github.com` offline so no real HTTP traffic leaves the sandbox.

## Source Anchors
- `packages/ui/src/features/settings/SettingsPage.tsx`
- `packages/ui/src/features/settings/CloudSyncSetup.tsx`
- `packages/ui/src/features/updater/UpdateBanner.tsx`
- `packages/ui/src/theme/useTheme.ts`
- `packages/ui/src/theme/m3-theme.ts`
- `e2e/settings-and-themes.spec.ts`
