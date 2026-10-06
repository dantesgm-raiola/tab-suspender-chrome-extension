# Changelog

All notable changes to Tab Suspender will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **Focus Mode** — enforce a hard limit on how many tabs stay open at once. When the
  limit is exceeded, the tab that has been open the longest is evicted first (FIFO):
  - Configurable limit of 1–20 tabs
  - Eviction by suspension (recoverable) or by closing, with a "Reopen" button on the
    notification to bring a closed batch back
  - Limit applies per window or across all windows
  - Pinned, audio-playing, whitelisted and currently active tabs always keep their slot
  - Toggle from the popup, the right-click menu, or a keyboard shortcut you assign at
    `chrome://extensions/shortcuts`
  - Badge shows `open/limit` while Focus Mode is on
  - Focus sessions feed the Focus Mode panel on the statistics dashboard

## [1.0.0] - 2024-12-01

### Added

- Auto-suspend inactive tabs after configurable timeout (5 minutes to 24 hours)
- Auto-restore tabs when clicked/focused
- Domain whitelist to protect important sites from suspension
- Default whitelist includes Gmail, Google Calendar, and Google Docs
- Suspend all inactive tabs with one click
- Restore all suspended tabs with one click
- Whitelist current site from the popup
- Tab search and filtering (all, active, suspended, idle)
- Memory savings tracking (per-session and all-time)
- Statistics dashboard with historical charts
- Tab protection rules:
  - Never suspend tabs playing audio
  - Never suspend tabs with unsaved form data
  - Never suspend pinned tabs
  - Never suspend the active tab
- Memory pressure threshold for automatic suspension
- Keyboard shortcuts:
  - `Alt+S` - Suspend current tab
  - `Alt+Shift+S` - Suspend all other tabs
  - `Alt+R` - Restore all tabs
  - `Alt+W` - Whitelist current site
- Right-click context menu integration
- Settings import/export
- Onboarding flow for new users
- Suspended tab page showing original favicon, title, memory saved, and time suspended
- Badge counter showing number of suspended tabs
- Built on Chrome Manifest V3

[1.0.0]: https://github.com/theluckystrike/tab-suspender-chrome-extension/releases/tag/v1.0.0
