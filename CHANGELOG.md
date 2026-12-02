# Changelog

All notable changes to **Toggl Desktop** are documented in this file.

## [1.0.0] - 2026-12-02

Initial public release of the rebuilt native Rust + WebView2 desktop client for Toggl Track on Windows.

### Highlights
- **Native Rust + WebView2 Shell (`tao` / `wry` / `tray-icon` / `global-hotkey`)**: Single lightweight `.exe`, hardware-rendered tray clock badge showing live daily hours, taskbar progress toward daily goal, global shortcuts (`Ctrl+Alt+Space`, `Ctrl+Alt+S`), and native Windows lock/sleep idle & forgotten-timer detection.
- **Free 24-Hour Day Timeline (`Today`)**:
  - Drag anywhere on the ruler or click any untracked gap to log time freely without forced slots or overlapping constraints.
  - Drag edges to resize, drag blocks to move across the day, right-click or use inline controls to **Carve break** (`Split at...`), **Duplicate**, **Resume**, or **Delete**.
  - Custom sub-range scrubbing, horizontal pan/scroll across 00:00–24:00, live hour presets (`Full 24h`, `Work`, `6a–10p`), and an interactive **24-hour minimap** showing entry density and the active viewport.
  - **Quick Start Strip**: Drag-and-drop recent tasks directly onto any timestamp on the timeline, or start immediately with one click.
  - **Inline Pause / Break Flow**: Pause a running timer without losing momentum, see live break duration right in the log, and resume back into work effortlessly.
- **Polished Companion Screens**:
  - **Calendar**: 7-day interactive grid with off-hours shading, immediate live `now` indicator, hover time preview, drag-to-create, drag-to-move, drag-to-resize, and project summary filters (`Esc` or click to clear).
  - **Timesheet**: Weekly project/task matrix with clickable empty/filled cells, quick-add popovers, one-click row resume, and TSV/CSV summary copy (`Copy`).
  - **History**: Searchable & billable-filterable time entry log, single-row context menu, multi-select bulk project/delete editing, and CSV/Markdown report export (`Copy`).
  - **Settings**: Custom working hours (`Work day start` / `Work day end`), default timeline view, daily goal, idle & reminder thresholds, theme selector (`System` / `Light` / `Dark`), and local diagnostics.
  - **Signed-Out & Empty-Day UX**: Clean hero onboarding card when signed out, instant action buttons on empty days, and subtle pulsing live status indicators.
- **Floating Companion Windows**:
  - **Quick Entry** (`Ctrl+Alt+Space`): Keyboard-first launcher supporting `@Project` autocomplete, `14:00-15:30` / `40m` / `14:00-` / `-15m` time syntax, plus compact **Idle** and **Untracked Reminder** prompts.
  - **Mini Timer**: Compact always-on-top floating pill with Pause / Resume / Stop and double-click expand.
  - **Tray Popover**: Instant day summary, recent tasks, and quick navigation.
- **Offline-First Outbox Sync (`bridge.js`)**: Optimistic local mutations queued in persistent outbox storage with deduplication, conflict-safe timestamps, and fingerprinted incremental polling.
