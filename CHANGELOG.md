# Changelog

All notable changes to **Toggl Desktop** are documented in this file.

## [1.1.0] - 2026-12-04

### Changed
- **The time entry popup is rebuilt.**
  - The head says what you are editing: a time entry, a new entry, or the running timer.
  - Start, End and Duration each have a label.
  - The start's day sits under Start, with arrows and a date picker. A different end day shows under End.
  - "Length" presets and "Snap" buttons are named (`Start at 11:15`, `End at 14:00`).
  - A running timer gets **Stop now**.
  - The foot holds Delete, Cancel and Save, with a note that Enter saves and Esc cancels.
  - An entry being edited no longer opens with its whole name selected.

### Fixed
- **Entries over midnight** now show on both days: on the Today timeline, in the day's list (`23:00⁻¹ – 01:30` / `23:00 – 01:30⁺¹`) and in the Calendar, cut at midnight. Each day counts only its own hours, in every window and in the tray. History still lists an entry once, on the day it began, as Toggl does. A timer left running since yesterday also shows on yesterday's timeline. A night's work can be moved without being pulled back inside one day. The sleep after it is no longer shown as untracked.
- **A running timer can be changed where it is drawn, without stopping it first.** Dragging the block moves its start and the timer keeps running. Dragging its right edge back stops it at that time, and Undo sets it running again.
- **Typing an earlier start for the task already running** (`task -15m`, `14:00-`) now moves that timer's start. Before, it started a copy that counted the same minutes twice.
- **Another task backdated past the running timer's start** replaces that timer, with Undo.
- **A start time later today** (`16:00-` typed at 15:20) is refused. Before, it started a timer that had supposedly run since yesterday.
- **A timer started on another device** now ends a pause, even when its start was set to before the pause.
- **"A" (add time)** with a timer running since the night opens a stretch that can be saved.
- **Time planned for later today** no longer counts as tracked toward the goal, "Left" and "Done at" until it happens.
- **The duration field** reads a bare number over 99 as hours and minutes (`130` is 1:30), as Toggl does.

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
