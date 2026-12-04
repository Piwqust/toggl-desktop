<div align="center">
  <img src="docs/media/logo.png" alt="Toggl Desktop Logo" width="108" height="108" />
  <h1>Toggl Desktop</h1>
  <p>
    <strong>A lightweight, ultra-responsive native Windows desktop client for Toggl Track, rebuilt in Rust + WebView2.</strong>
  </p>
  <p>
    <em>Free 24-hour interactive day timeline · Instant gap carving · Drag-and-drop Quick Start · Offline-first outbox sync</em>
  </p>

  <p>
    <a href="https://github.com/Piwqust/toggl-desktop/releases/latest">
      <img src="https://img.shields.io/github/v/release/Piwqust/toggl-desktop?style=for-the-badge&color=e55a7b" alt="Latest Release" />
    </a>
    <img src="https://img.shields.io/badge/Windows-x64%20(WebView2)-0078D6?style=for-the-badge&logo=windows" alt="Windows x64" />
    <img src="https://img.shields.io/badge/Rust-Native%20Shell-DEA584?style=for-the-badge&logo=rust" alt="Rust" />
    <a href="LICENSE">
      <img src="https://img.shields.io/badge/License-MIT-2da608?style=for-the-badge" alt="MIT License" />
    </a>
    <a href="https://github.com/Piwqust/toggl-desktop/actions/workflows/ci.yml">
      <img src="https://img.shields.io/github/actions/workflow/status/Piwqust/toggl-desktop/ci.yml?branch=main&style=for-the-badge&label=CI" alt="CI Status" />
    </a>
  </p>

  <p>
    <a href="https://github.com/Piwqust/toggl-desktop/releases/latest"><strong>⬇️ Download for Windows (x64)</strong></a>
    &nbsp;·&nbsp;
    <a href="#key-features">Features</a>
    &nbsp;·&nbsp;
    <a href="#all-screens">Screenshots</a>
    &nbsp;·&nbsp;
    <a href="#shortcuts--syntax">Shortcuts</a>
    &nbsp;·&nbsp;
    <a href="#на-русском--russian-highlights">По-русски</a>
  </p>
</div>

---

<div align="center">
  <img src="docs/media/hero-today-dark.png" alt="Toggl Desktop — Today Free 24h Timeline (Dark Mode)" width="100%" />
  <br />
  <sub><strong>Today</strong> in Dark Mode — live timer indicator, free 24-hour timeline with interactive minimap, Quick Start tasks, and daily goal tracking.</sub>
</div>

<br />

<div align="center">
  <img src="docs/media/hero-today-light.png" alt="Toggl Desktop — Today Free 24h Timeline (Light Mode)" width="100%" />
  <br />
  <sub>Crisp native <strong>Light Mode</strong> synced with Windows theme or toggled manually in Settings.</sub>
</div>

---

## Why We Rebuilt Toggl Desktop in Rust

Official desktop time trackers often feel heavy, rigid, or trapped behind Electron memory overhead and inflexible lists. We rebuilt **Toggl Desktop** from the ground up as a single tiny native binary powered by **Rust (`tao` / `wry` / `windows-sys`)** and **Microsoft Edge WebView2** — keeping WebView2's built-in session cookie store while redesigning every screen around effortless day-to-day time editing:

- **Single lightweight native `.exe`** — fast cold start, low idle footprint, hardware-accelerated UI.
- **Zero forced slots or rigid order** — place entries anywhere on the 24-hour timeline, leave natural untracked breaks, overlap or adjust freely, and carve breaks right out of existing blocks.
- **True offline-first reliability** — every start, stop, split, edit, or delete saves immediately to a persistent local outbox and reconciles safely with Toggl Track `/api/v9` without duplicating or clobbering changes from other devices.
- **Native Windows OS integration** — live daily hours badge on the system tray icon, taskbar goal progress bar, Windows lock/sleep idle detection, forgotten-timer recovery, and global system hotkeys.

---

## Live Demos

<table>
  <tr>
    <td width="55%" align="center">
      <strong>Free 24h Timeline: Drag Gaps, Quick Start Drop &amp; Zoom</strong><br /><br />
      <img src="docs/media/demo-timeline.gif" alt="24h Timeline Demo" width="100%" />
    </td>
    <td width="45%" align="center">
      <strong>Quick Entry (<code>Ctrl+Alt+Space</code>)</strong><br /><br />
      <img src="docs/media/demo-quick.gif" alt="Quick Entry Demo" width="100%" />
    </td>
  </tr>
</table>

---

## Key Features

### Interactive 24-Hour Day Timeline (`Today`)
- **Free creation anywhere**: Drag across any stretch of the day (or single-click empty space for a quick 30-minute block) without fighting rigid grid snapping — hold `Alt` anytime to invert between **5m snap** and **1m free positioning**.
- **24h Minimap & Presets**: Jump smoothly between **Work** hours (`08:00–18:00` or custom working hours), **Full 24h**, or custom scrubbed sub-ranges via the ruler, `Ctrl+Scroll` zoom, `Space + drag` pan, or the **• Now** anchor.
- **Untracked Gaps & Break Carving**: Untracked stretches appear right in context with a one-click `+ Add entry`, or drag inside a gap to log only part of it. Right-click any block to **Insert untracked break** (`Split at…`) or duplicate/continue.
- **Pause / Break Flow**: Pause a running timer to turn the active stretch into a tracked break, then resume the exact same task with one click.
- **Quick Start Drag & Drop**: Drag any recent or pinned task from **Quick start** directly onto any timestamp on the timeline, or launch it with `Alt+1…9`.

### Built-In Companion Windows
- **Quick Entry (`Ctrl+Alt+Space`)**: Keyboard-first launcher with inline `@Project` autocomplete and smart time parsing (`40m`, `14:00-15:30`, `14:00-`, `-15m`).
- **Floating Mini Timer**: Compact always-on-top pill showing elapsed time, Pause/Resume, Stop, and double-click expand.
- **System Tray Popover**: Live daily hours rendered directly on the taskbar tray icon plus an instant checklist of today's tasks.
- **Idle & Away Recovery**: Automatically detects Windows lock, screen sleep, or keyboard/mouse inactivity and lets you **Discard & continue**, **Stop at away time**, or **Keep**.

---

## All Screens

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/media/calendar.png" alt="Weekly Calendar Grid" width="100%" />
      <br /><sub><strong>Calendar</strong> — 7-day grid with off-hours shading, live <code>now</code> bar, hover timestamp preview, and project filter chips.</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/media/timesheet.png" alt="Weekly Timesheet" width="100%" />
      <br /><sub><strong>Timesheet</strong> — Click any empty cell to log time, click filled cells to jump straight into edits, or hover rows to start tracking.</sub>
    </td>
  </tr>
  <tr>
    <td width="50%" align="center">
      <img src="docs/media/history.png" alt="History Search & Filtering" width="100%" />
      <br /><sub><strong>History</strong> — Instant text search, billable-only filter, single-row context menus, multi-select bulk editing, and clipboard CSV/Markdown export.</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/media/companion-strip.png" alt="Companion Windows: Quick Entry, Idle Prompt, Mini Timer, Tray Menu" width="100%" />
      <br /><sub><strong>Companion Windows</strong> — Quick Entry launcher, Idle/Away recovery dialog, floating Mini Timer pill, and System Tray popover.</sub>
    </td>
  </tr>
</table>

---

## Shortcuts & Syntax

### Keyboard & Timeline Controls

| Shortcut | Action |
| :--- | :--- |
| `Ctrl+Alt+Space` | Global Quick Entry launcher (anywhere in Windows) |
| `Ctrl+Alt+S` | Global Start / Stop active timer |
| `Ctrl+1` … `Ctrl+4` | Switch between **Today**, **Calendar**, **Timesheet**, **History** |
| `N` / `P` | Focus description bar / Toggle Pause & Resume |
| `T` / `Alt+Left` / `Alt+Right` | Jump to **Today** / Navigate previous or next day |
| `Alt+1` … `Alt+9` | Start task #1–9 from **Quick start** |
| `Drag ruler` / `Space + drag` | Pan freely across all 24 hours |
| `Ctrl + Scroll` | Zoom timeline smoothly around cursor |
| `Alt + Drag` | Temporarily toggle between `5m` snap and `1m` free placement |
| `Esc` | Clear active project filter, close popup, or hide window |

> Shortcuts use physical key codes so `N`, `P`, `T`, and `A` work seamlessly even when a Russian or non-Latin keyboard layout is active.

### Quick Entry & Command Syntax

| Token | Meaning | Example |
| :--- | :--- | :--- |
| `@Project` | Pick and attach a project via autocomplete | `Refactor sync @Jupiter` |
| `40m` / `1.5h` / `1:30` | Log finished duration ending now | `Code review 45m` |
| `14:00-15:30` | Log exact time span (handles overnight ranges) | `Standup 09:30-10:00` |
| `14:00-` / `-15m` | Start a running timer backdated to earlier | `Deep work -15m` |

---

## Installation

1. Ensure Windows 10 or Windows 11 (x64) has **Microsoft Edge WebView2 Runtime** (pre-installed on Windows 11 and modern Windows 10).
2. Download `toggl-desktop-v1.1.0-windows-x64.exe` (standalone binary) or `.zip` from the [**Releases page**](https://github.com/Piwqust/toggl-desktop/releases/latest).
3. Launch `toggl-desktop.exe` and sign in to your Toggl Track account inside the native window.
4. *(Optional)* Verify checksums against `SHA256SUMS.txt`:
   ```powershell
   Get-FileHash .\toggl-desktop-v1.1.0-windows-x64.exe -Algorithm SHA256
   ```

---

## Building from Source & Running Tests

### Prerequisites
- [Rust toolchain](https://rustup.rs/) (stable MSVC target on Windows)
- Node.js 20+ (for Playwright UI, Offline Sync, and E2E binary tests)

### Build & Verify

```powershell
# Run Rust unit tests (idle state machine, tray rendering, shell helpers)
cargo test

# Install UI test dependencies & run 89 offline sync + UI tests
cd tests/ui
npm ci
cd ../..
node --test --test-concurrency=1 tests/ui/sync.test.mjs tests/ui/ui.test.mjs

# Build optimized release binary
cargo build --release

# Run full Windows WebView2 binary smoke test
$env:TOGGL_EXE = 'target/release/toggl-desktop.exe'
node --test tests/ui/app.test.mjs
```

---

## Privacy & Security

- Your Toggl Track session cookie stays strictly inside **WebView2's local user data profile** (`%LOCALAPPDATA%\toggl-desktop`).
- API credentials are **never** written to `localStorage`, plaintext config files, or outbox queues.
- All network calls go directly to `https://track.toggl.com/api/v9` over HTTPS with zero telemetry or third-party analytics.

---

## На русском / Russian Highlights

Мы полностью пересобрали **Toggl Desktop** для Windows на **Rust + WebView2** — получился быстрый, лёгкий нативный клиент в одном `.exe` с фокусом на максимально удобную работу с днём:

- **Свободный 24-часовой таймлайн (`Today`)**: перетаскивайте и растягивайте блоки в любое место без жёсткой сетки, оставляйте естественные перерывы, вставляйте паузу прямо внутрь записи (`Split at…`), перетаскивайте задачи из **Quick start** на нужное время и масштабируйте день (`24h` / `Work` / миникарта).
- **Быстрый ввод с клавиатуры (`Ctrl+Alt+Space`)**: автодополнение `@Проект`, умный разбор длительности и интервалов (`40m`, `14:00-15:30`, `14:00-`, `-15m`) и горячие клавиши, которые работают **даже в русской раскладке** (`N`, `P`, `T`, `A`).
- **Надёжный офлайн-синк**: все действия сохраняются мгновенно в локальную очередь и бережно доезжают до Toggl без потери правок с других устройств.
- **Все остальные экраны и виджеты**: обновлённые **Calendar**, **Timesheet** (клик по любой ячейке), **History** (живой поиск и фильтр `$`), **Settings**, компактный плавающий **Mini Timer**, треевый поповер со счётчиком часов на иконке и окно возврата после простоя (**Idle / Away**).
- 👉 [**Скачать готовый `.exe` для Windows x64**](https://github.com/Piwqust/toggl-desktop/releases/latest)

---

<div align="center">
  <sub>Built with Rust, Win32, WebView2, and Playwright verification · <a href="LICENSE">MIT License</a></sub>
</div>
