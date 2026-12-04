//! Toggl Track as a desktop app built around one working day: a "Today" window (time tracked
//! against the daily goal, today's entries, starting a task or adding time in one line), a mini
//! timer, a quick-entry panel on a global hotkey, an idle-time prompt and tray controls.
//!
//! All of them drive the timer through ui/bridge.js, which lives in a nearly empty page on the
//! Toggl origin inside a hidden window. That page shares the web app's login, so the heavy web app
//! itself is loaded only while its own window is open (it is where the user logs in) and is
//! dropped again once that window has been closed.

#![windows_subsystem = "windows"]

mod icon;
mod idle;
mod placement;
mod win;

use std::{
    env, fs,
    path::PathBuf,
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use global_hotkey::{
    hotkey::{Code, HotKey, Modifiers},
    GlobalHotKeyEvent, GlobalHotKeyManager, HotKeyState,
};
use idle::{IdleWatch, Running};
use placement::{MiniState, WindowState};
use serde_json::{json, Map, Value};
use tao::{
    dpi::{LogicalSize, PhysicalPosition, PhysicalSize},
    event::{Event, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget},
    monitor::MonitorHandle,
    platform::windows::{WindowBuilderExtWindows, WindowExtWindows},
    window::{Icon as WindowIcon, Window, WindowBuilder, WindowId},
};
use tray_icon::{Icon as TrayImage, MouseButton, MouseButtonState, Rect as TrayRect, TrayIcon, TrayIconBuilder, TrayIconEvent};
use wry::{
    MemoryUsageLevel, NewWindowResponse, PageLoadEvent, WebContext, WebView, WebViewBuilder,
    WebViewBuilderExtWindows, WebViewExtWindows,
};

const START_URL: &str = "https://track.toggl.com/timer";
/// A tiny text file on the Toggl origin: the page the bridge script lives in.
const BRIDGE_HOST_URL: &str = "https://track.toggl.com/robots.txt";
const DEFAULT_TITLE: &str = "Toggl Track";
const BRIDGE_JS: &str = include_str!("ui/bridge.js");
const PAGE_JS: &str = include_str!("ui/page.js");
const MINI_HTML: &str = include_str!("ui/mini.html");
const QUICK_HTML: &str = include_str!("ui/quick.html");
const TODAY_HTML: &str = include_str!("ui/today.html");
const TRAY_HTML: &str = include_str!("ui/tray.html");
// Toggl's look, shared by the app's own pages: the Inter font, the theme tokens, icons and helpers.
const SHARED_CSS: [&str; 2] = [include_str!("ui/inter.css"), include_str!("ui/toggl.css")];
const SHARED_JS: &str = include_str!("ui/toggl.js");

/// Hosts of the web app itself: links to them that ask for a new window open in ours.
const APP_HOSTS: [&str; 2] = ["track.toggl.com", "accounts.toggl.com"];
/// Sign-in providers whose popups must stay inside the app to finish the login.
const AUTH_HOSTS: [&str; 3] = ["accounts.google.com", "appleid.apple.com", "login.microsoftonline.com"];

// Panel sizes in logical pixels.
const MINI_SIZE: (f64, f64) = (380.0, 60.0);
const QUICK_SIZE: (f64, f64) = (640.0, 440.0);
const IDLE_PROMPT_SIZE: (f64, f64) = (440.0, 268.0);
/// The tray icon's menu; its page reports the height it needs.
const TRAY_SIZE: (f64, f64) = (320.0, 460.0);
/// Wide and low by default: the day strip across the top, the list beside the timer bar.
const TODAY_SIZE: (f64, f64) = (1240.0, 680.0);
/// Toggl's dark background, used until the web app reports its real theme.
const DEFAULT_BACKGROUND: (u8, u8, u8, u8) = (27, 27, 27, 255);

const TICK: Duration = Duration::from_secs(5);
const POLL_EVERY: Duration = Duration::from_secs(30);
/// How long the web app stays loaded after its window was closed to the tray.
const UNLOAD_SITE_AFTER: Duration = Duration::from_secs(30);
/// The bridge answers every poll; this much silence means its page is gone (no connection).
const BRIDGE_SILENCE_LIMIT: Duration = Duration::from_secs(90);
/// Before the bridge has reported at all (no network at sign-in, say), its page is tried again
/// sooner: after this long, then twice, four and eight times as long.
const BRIDGE_FIRST_RETRY: Duration = Duration::from_secs(10);
/// Changes given before the bridge is there are kept for it, up to this many.
const BRIDGE_QUEUE_LIMIT: usize = 100;
/// Refused changes listed in one notice, the latest ones.
const NOTICE_LIMIT: usize = 4;
/// This long between two ticks means the computer slept: everything is read again.
const SLEPT_AFTER_MS: i64 = 60_000;
/// A tray click counts as one on the day window when that had the focus this recently.
const JUST_FOCUSED: Duration = Duration::from_millis(700);
/// This long without input means the user is not at the computer: no reminder to track.
const AWAY_RESET_SECS: u64 = 5 * 60;

enum UserEvent {
    Tray(TrayIconEvent),
    Hotkey(u32),
    /// The web app's page title changed.
    Title(String),
    /// A link asked for a new window but belongs in the main one.
    Navigate(String),
    /// Another launch of the app asked this one to show itself.
    Show,
    /// JSON from the bridge script: timer state or an error.
    Bridge(String),
    /// JSON from the script in the web app's pages: theme colours or the current address.
    Page(String),
    /// A page of the web app finished loading (its address).
    SiteLoaded(String),
    /// JSON from the mini timer or the quick panel.
    Panel(String),
}

/// What the user set on the Settings page, kept in settings.json.
#[derive(Clone, Copy)]
struct Settings {
    /// The user's own daily goal; 0 = use the goal from Toggl.
    goal_minutes: u64,
    /// Idle time that counts as being away from a running timer; 0 = no idle detection.
    idle_minutes: u64,
    /// Time at the computer with no timer running before a reminder; 0 = no reminders (the default:
    /// the reminder is only for those who switch it on).
    remind_minutes: u64,
    /// Whether reminders come on Saturday and Sunday too.
    reminder_weekends: bool,
    /// Keep the mini timer and the prompts away while something fills the screen.
    hide_in_fullscreen: bool,
}

impl Settings {
    fn load(path: &PathBuf) -> Self {
        let saved = fs::read_to_string(path).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok());
        let number = |key: &str, default: u64| saved.as_ref().and_then(|value| value[key].as_u64()).unwrap_or(default);
        let flag = |key: &str, default: bool| saved.as_ref().and_then(|value| value[key].as_bool()).unwrap_or(default);
        Self {
            goal_minutes: number("goal_minutes", 0),
            idle_minutes: number("idle_minutes", 5),
            remind_minutes: number("remind_minutes", 0),
            reminder_weekends: flag("reminder_weekends", false),
            hide_in_fullscreen: flag("hide_in_fullscreen", true),
        }
    }

    fn to_json(self) -> Value {
        json!({
            "goal_minutes": self.goal_minutes,
            "idle_minutes": self.idle_minutes,
            "remind_minutes": self.remind_minutes,
            "reminder_weekends": self.reminder_weekends,
            "hide_in_fullscreen": self.hide_in_fullscreen,
        })
    }

    fn save(&self, path: &PathBuf) {
        let _ = fs::write(path, self.to_json().to_string());
    }
}

/// What the quick window is showing while it is open. The prompts wait for an answer; quick
/// entry goes away when the user turns to something else.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum QuickMode {
    Entry,
    Idle,
    Reminder,
    /// A change Toggl refused while no window was there to say so.
    Notice,
}

/// The running time entry, as far as the shell itself needs it.
struct Timer {
    id: i64,
    start_ms: i64,
    label: String,
}

struct App {
    verbose: bool,
    /// Test mode: everything runs, but no window is ever shown.
    headless: bool,
    quitting: bool,
    proxy: EventLoopProxy<UserEvent>,
    web_context: WebContext,
    /// WebView2 arguments in place of wry's defaults; every webview must get the same ones.
    browser_args: Option<String>,

    /// The day view: the window the user actually works with.
    today: Window,
    today_view: WebView,
    today_state: Option<WindowState>,
    today_state_file: PathBuf,

    /// The window for the Toggl web app itself: logging in, and anything the day view lacks.
    main: Window,
    /// The Toggl web app. Loaded only while its window is in use.
    site: Option<WebView>,
    /// Where in the web app the user was, to return there after a reload.
    site_url: String,
    /// When the main window went to the tray with the web app still loaded.
    site_hidden_since: Option<Instant>,

    /// Never shown; exists to hold the bridge's page.
    _bridge_window: Window,
    bridge_view: WebView,
    bridge_heard: Instant,
    /// The bridge's page has reported the account's state since it was (re)loaded.
    bridge_ready: bool,
    /// Changes given while it was not, to be handed over when it is.
    bridge_queue: Vec<Value>,
    /// Reloads of the bridge's page without hearing from it.
    bridge_reloads: u32,

    mini: Window,
    mini_view: WebView,
    quick: Window,
    quick_view: WebView,
    /// What the quick window shows; None while it is closed.
    quick_open: Option<QuickMode>,
    quick_opened: Instant,
    /// When the day window last lost the focus: a tray click takes it away just before the click
    /// arrives.
    today_blurred: Option<Instant>,

    tray: Option<TrayIcon>,
    /// The tray icon's menu: a Toggl-styled panel instead of the system menu.
    tray_menu: Window,
    tray_view: WebView,
    /// Where the tray icon was when the menu was opened (physical pixels), to place the menu by it.
    tray_anchor: Option<TrayRect>,
    /// The menu's height in logical pixels, as its page last reported.
    tray_height: f64,
    /// When the tray menu was opened: a loss of focus right after that is the taskbar's, not the user's.
    tray_opened: Instant,
    /// Today or the main window was moved or resized: where they are gets saved on the next tick.
    placement_changed: bool,
    _hotkeys: Option<GlobalHotKeyManager>,
    hotkey_quick: u32,
    hotkey_toggle: u32,
    /// Whether the two global shortcuts are ours: another program may hold one.
    hotkeys_work: [bool; 2],
    /// The mini timer is out of the way of something filling the screen.
    mini_tucked: bool,
    /// When the last tick ran (ms since the epoch) and the day it fell on.
    ticked_ms: i64,
    ticked_day: u16,

    autostart_name: String,
    autostart_arguments: String,
    window_state: Option<WindowState>,
    window_state_file: PathBuf,
    mini_state: MiniState,
    mini_state_file: PathBuf,
    mini_moved: bool,
    /// The web app's theme colours, kept on disk so the panels match it before it is ever loaded.
    theme: Option<Value>,
    theme_file: PathBuf,

    /// Everything the bridge has reported, merged: what a panel needs when it (re)loads.
    state: Map<String, Value>,
    signed_in: bool,
    timer: Option<Timer>,
    /// What the tray icon shows now: (work going on, whole hours tracked today, goal reached).
    tray_icon_shown: Option<(bool, u32, bool)>,
    /// Last tooltip sent to the tray icon.
    tray_tooltip_shown: Option<String>,
    /// Last progress state/value and window visibility sent to the taskbar.
    taskbar_shown: Option<(win::TaskbarProgress, u64, bool, bool)>,
    /// The day's progress on the windows' taskbar buttons.
    taskbar: Option<win::Taskbar>,
    title_shows_running: bool,
    /// Absences with a timer running, and the question about the latest one.
    idle: IdleWatch,
    /// Changes Toggl refused while the day window was away, until the user has seen them.
    notices: Vec<Value>,
    settings: Settings,
    settings_file: PathBuf,
    /// How the day window is laid out (pinned tasks, timeline range): whatever the page sends, kept in prefs.json.
    prefs: Value,
    prefs_file: PathBuf,
    /// Since when the user has been at the computer with no timer running.
    untracked_since: Option<Instant>,
    /// No reminder to track before this moment (it was snoozed, or one was just shown).
    remind_after: Instant,
    last_poll: Instant,
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    let flag = |name: &str| args.iter().any(|arg| arg == name);
    let (start_hidden, verbose, headless) = (flag("--hidden"), flag("--verbose"), flag("--headless"));
    // A profile is a separate login with its own windows: `--profile=work`.
    let profile: String = args
        .iter()
        .find_map(|arg| arg.strip_prefix("--profile="))
        .unwrap_or("")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    let suffix = if profile.is_empty() { String::new() } else { format!("-{profile}") };
    // For the end-to-end test: `--remote-debugging-port=9300` opens WebView2's DevTools port.
    // It goes in through the app because WebView2 ignores WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS
    // in some setups (GitHub's Windows runners), while the app's own arguments always reach it.
    let browser_args = args
        .iter()
        .find_map(|arg| arg.strip_prefix("--remote-debugging-port="))
        .and_then(|port| port.parse::<u16>().ok())
        .map(|port| format!("{WRY_BROWSER_ARGS} --remote-debugging-port={port}"));

    // A second launch only brings the running copy to the front.
    let wake_other = !start_hidden && !headless;
    let Some(instance) = win::InstanceSignal::claim(&format!("Local\\toggl-desktop{suffix}-show-window"), wake_other)
    else {
        return;
    };

    let data_dir = env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(env::temp_dir)
        .join(format!("toggl-desktop{suffix}"));
    let _ = fs::create_dir_all(&data_dir);
    let window_state_file = data_dir.join("window.txt");
    let mini_state_file = data_dir.join("mini.txt");
    let today_state_file = data_dir.join("today.txt");
    let theme_file = data_dir.join("theme.json");
    let settings_file = data_dir.join("settings.json");
    let prefs_file = data_dir.join("prefs.json");

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let proxy = event_loop.create_proxy();
    forward_events(&proxy, instance);
    let monitors: Vec<MonitorHandle> = event_loop.available_monitors().collect();

    // The day view.
    let today_state = WindowState::load(&today_state_file);
    let mut builder = WindowBuilder::new()
        .with_title("Today — Toggl Track")
        .with_visible(false)
        .with_min_inner_size(LogicalSize::new(400.0, 440.0))
        .with_window_icon(WindowIcon::from_rgba(icon::render(64, true), 64, 64).ok());
    builder = match today_state {
        Some(s) if s.is_on_screen(&monitors) => builder
            .with_inner_size(PhysicalSize::new(s.w, s.h))
            .with_position(PhysicalPosition::new(s.x, s.y))
            .with_maximized(s.maximized),
        _ => builder.with_inner_size(LogicalSize::new(TODAY_SIZE.0, TODAY_SIZE.1)),
    };
    let today = builder.build(&event_loop).expect("failed to create the day window");

    // The web app's window. The web app is put into it when it is first shown.
    let window_state = WindowState::load(&window_state_file);
    let mut builder = WindowBuilder::new()
        .with_title(DEFAULT_TITLE)
        .with_visible(false)
        .with_min_inner_size(LogicalSize::new(480.0, 360.0))
        .with_window_icon(WindowIcon::from_rgba(icon::render(64, true), 64, 64).ok());
    builder = match window_state {
        Some(s) => {
            let sized = builder.with_inner_size(PhysicalSize::new(s.w, s.h)).with_maximized(s.maximized);
            if s.is_on_screen(&monitors) {
                sized.with_position(PhysicalPosition::new(s.x, s.y))
            } else {
                sized
            }
        }
        None => builder.with_inner_size(LogicalSize::new(1240.0, 820.0)),
    };
    let main = builder.build(&event_loop).expect("failed to create the main window");

    // Mini timer and quick panel: small borderless windows with local pages.
    let mini_state = MiniState::load(&mini_state_file);
    let mini = panel_window("Toggl — mini timer", MINI_SIZE).build(&event_loop).expect("failed to create the mini timer");
    let mini_size = mini.outer_size();
    let mini_position = mini_state
        .position
        .filter(|(x, y)| placement::is_reachable(*x, *y, mini_size.width, &monitors))
        .or_else(|| {
            // Default: the bottom right corner of the primary screen, clear of the taskbar.
            let monitor = event_loop.primary_monitor().or_else(|| monitors.first().cloned())?;
            let (origin, size, scale) = (monitor.position(), monitor.size(), monitor.scale_factor());
            Some((
                origin.x + size.width as i32 - mini_size.width as i32 - (24.0 * scale) as i32,
                origin.y + size.height as i32 - mini_size.height as i32 - (72.0 * scale) as i32,
            ))
        });
    if let Some((x, y)) = mini_position {
        mini.set_outer_position(PhysicalPosition::new(x, y));
    }
    let quick = panel_window("Toggl — quick entry", QUICK_SIZE).build(&event_loop).expect("failed to create the quick panel");
    let tray_menu = panel_window("Toggl Track", TRAY_SIZE).build(&event_loop).expect("failed to create the tray menu");
    win::round_corners(mini.hwnd());
    win::round_corners(quick.hwnd());
    win::round_corners(tray_menu.hwnd());
    let bridge_window = WindowBuilder::new()
        .with_title("Toggl — bridge")
        .with_visible(false)
        .with_decorations(false)
        .with_skip_taskbar(true)
        .with_inner_size(LogicalSize::new(200.0, 100.0))
        .build(&event_loop)
        .expect("failed to create the bridge window");

    let mut web_context = WebContext::new(Some(data_dir.join("webview")));
    let args = browser_args.as_deref();
    let views = build_bridge(&bridge_window, &mut web_context, args, &proxy).and_then(|bridge_view| {
        let mini_view = build_panel(&mini, &mut web_context, args, MINI_HTML, &proxy)?;
        let quick_view = build_panel(&quick, &mut web_context, args, QUICK_HTML, &proxy)?;
        let today_view = build_panel(&today, &mut web_context, args, TODAY_HTML, &proxy)?;
        let tray_view = build_panel(&tray_menu, &mut web_context, args, TRAY_HTML, &proxy)?;
        Ok((bridge_view, mini_view, quick_view, today_view, tray_view))
    });
    let (bridge_view, mini_view, quick_view, today_view, tray_view) = match views {
        Ok(views) => views,
        Err(error) => {
            win::message_box(&format!(
                "Couldn’t start WebView2: {error}\n\nInstall the Microsoft Edge WebView2 Runtime and start the app again."
            ));
            return;
        }
    };
    // Pages nobody is looking at give their memory back to the system.
    let _ = bridge_view.set_memory_usage_level(MemoryUsageLevel::Low);
    let _ = quick_view.set_memory_usage_level(MemoryUsageLevel::Low);
    let _ = today_view.set_memory_usage_level(MemoryUsageLevel::Low);
    let _ = tray_view.set_memory_usage_level(MemoryUsageLevel::Low);

    // Tray. Without its icon nothing could bring a hidden window back, so closing then quits.
    // A left click shows or hides Today; a right click opens the app's own menu panel.
    let autostart_name = format!("TogglDesktop{suffix}");
    let tray = if headless {
        None
    } else {
        TrayIconBuilder::new()
            .with_tooltip(DEFAULT_TITLE)
            .with_icon(tray_image(false, None))
            .build()
            .ok()
    };

    // Global hotkeys. A combination another program already holds is simply not registered.
    let hotkey_quick = HotKey::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::Space);
    let hotkey_toggle = HotKey::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyS);
    let hotkeys = if headless { None } else { GlobalHotKeyManager::new().ok() };
    let mut hotkeys_work = [headless || hotkeys.is_some(); 2];
    if let Some(manager) = &hotkeys {
        for (hotkey, works) in [hotkey_quick, hotkey_toggle].into_iter().zip(&mut hotkeys_work) {
            if let Err(error) = manager.register(hotkey) {
                *works = false;
                if verbose {
                    println!("hotkey not registered: {error}");
                }
            }
        }
    }

    let theme = fs::read_to_string(&theme_file)
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .filter(Value::is_object);
    let mut app = App {
        verbose,
        headless,
        quitting: false,
        proxy,
        web_context,
        browser_args,
        today,
        today_view,
        today_state,
        today_state_file,
        main,
        site: None,
        site_url: START_URL.to_string(),
        site_hidden_since: None,
        _bridge_window: bridge_window,
        bridge_view,
        bridge_heard: Instant::now(),
        bridge_ready: false,
        bridge_queue: Vec::new(),
        bridge_reloads: 0,
        mini,
        mini_view,
        quick,
        quick_view,
        quick_open: None,
        quick_opened: Instant::now(),
        today_blurred: None,
        tray,
        tray_menu,
        tray_view,
        tray_anchor: None,
        tray_height: TRAY_SIZE.1,
        tray_opened: Instant::now(),
        placement_changed: false,
        _hotkeys: hotkeys,
        hotkey_quick: hotkey_quick.id(),
        hotkey_toggle: hotkey_toggle.id(),
        hotkeys_work,
        mini_tucked: false,
        ticked_ms: now_ms(),
        ticked_day: win::local_time().wDay,
        autostart_arguments: if profile.is_empty() { "--hidden".into() } else { format!("--hidden --profile={profile}") },
        autostart_name,
        window_state,
        window_state_file,
        mini_state,
        mini_state_file,
        mini_moved: false,
        theme,
        theme_file,
        state: Map::new(),
        signed_in: false,
        timer: None,
        tray_icon_shown: None,
        tray_tooltip_shown: None,
        taskbar_shown: None,
        taskbar: if headless { None } else { win::Taskbar::new() },
        title_shows_running: false,
        idle: IdleWatch::default(),
        notices: Vec::new(),
        settings: Settings::load(&settings_file),
        settings_file,
        prefs: fs::read_to_string(&prefs_file)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({})),
        prefs_file,
        untracked_since: None,
        remind_after: Instant::now(),
        last_poll: Instant::now(),
    };

    if !headless {
        if !start_hidden || app.tray.is_none() {
            app.show_today();
        }
        if app.mini_state.visible {
            win::show(app.mini.hwnd(), false);
        }
    }

    let mut next_tick = Instant::now() + TICK;
    event_loop.run(move |event, target, control_flow| {
        match event {
            Event::WindowEvent { window_id, event, .. } => app.on_window_event(window_id, event),
            Event::UserEvent(event) => app.on_user_event(event, target),
            _ => {}
        }
        if Instant::now() >= next_tick {
            app.tick(target);
            next_tick = Instant::now() + TICK;
        }
        *control_flow = if app.quitting { ControlFlow::Exit } else { ControlFlow::WaitUntil(next_tick) };
    });
}

impl App {
    fn on_window_event(&mut self, window_id: WindowId, event: WindowEvent) {
        if (window_id == self.today.id() || window_id == self.main.id())
            && matches!(event, WindowEvent::Moved(_) | WindowEvent::Resized(_))
        {
            self.placement_changed = true;
        }
        if window_id == self.today.id() {
            if let WindowEvent::CloseRequested = event {
                // With no tray icon nothing could bring the app back, so closing the day view quits.
                if self.tray.is_some() || self.headless {
                    self.hide_today();
                } else {
                    self.quit();
                }
            }
        } else if window_id == self.main.id() {
            if let WindowEvent::CloseRequested = event {
                self.hide_main();
            }
        } else if window_id == self.quick.id() {
            // No reaction to `Focused(false)` here: tao reports it the moment the keyboard focus
            // moves into the webview, which is exactly when the panel opens. The page reports a
            // real loss of focus itself (the "blur" command).
            if let WindowEvent::CloseRequested = event {
                self.close_quick();
            }
        } else if window_id == self.mini.id() {
            if let WindowEvent::Moved(position) = event {
                self.mini_state.position = Some((position.x, position.y));
                self.mini_moved = true;
            }
        }
    }

    fn on_user_event(&mut self, event: UserEvent, target: &EventLoopWindowTarget<UserEvent>) {
        match event {
            UserEvent::Tray(TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }) => {
                // The icon hides the day window only when that is what the user was looking at;
                // one lying behind other windows comes to the front instead.
                let in_front = win::is_foreground(self.today.hwnd())
                    || self.today_blurred.is_some_and(|at| at.elapsed() < JUST_FOCUSED);
                if self.today.is_visible() && !self.today.is_minimized() && in_front {
                    self.hide_today();
                } else {
                    self.show_today();
                }
            }
            UserEvent::Tray(TrayIconEvent::Click {
                button: MouseButton::Right,
                button_state: MouseButtonState::Up,
                rect,
                ..
            }) => self.open_tray_menu(rect),
            UserEvent::Tray(_) => {}
            UserEvent::Hotkey(id) if id == self.hotkey_quick => {
                // The same shortcut puts quick entry away again.
                if self.quick_open == Some(QuickMode::Entry) && win::is_foreground(self.quick.hwnd()) {
                    self.close_quick();
                } else {
                    self.open_quick(target);
                }
            }
            UserEvent::Hotkey(id) if id == self.hotkey_toggle => self.bridge(json!({ "op": "toggle" })),
            UserEvent::Hotkey(_) => {}
            UserEvent::Title(title) => {
                let title = title.trim();
                self.main.set_title(if title.is_empty() { DEFAULT_TITLE } else { title });
                // The page shows a timer starting or stopping before the next poll would notice.
                let running = shows_running_timer(title);
                if running != self.title_shows_running {
                    self.title_shows_running = running;
                    self.bridge(json!({ "op": "refresh" }));
                }
            }
            UserEvent::Navigate(url) => {
                let already_loaded = self.site.is_some();
                self.site_url = url.clone();
                self.show_main();
                if let Some(site) = self.site.as_ref().filter(|_| already_loaded) {
                    let _ = site.load_url(&url);
                }
            }
            UserEvent::Show => self.show_today(),
            UserEvent::Bridge(raw) => self.on_bridge(&raw, target),
            UserEvent::Page(raw) => self.on_page(&raw),
            // Arriving in the web app proper usually means a login just succeeded.
            UserEvent::SiteLoaded(url) if host_of(&url) == APP_HOSTS[0] => self.bridge(json!({ "op": "refresh" })),
            UserEvent::SiteLoaded(_) => {}
            UserEvent::Panel(raw) => self.on_panel(&raw, target),
        }
    }

    /// Timer state, sync status or an error from the bridge script: relay it to the panels and
    /// the tray.
    fn on_bridge(&mut self, raw: &str, target: &EventLoopWindowTarget<UserEvent>) {
        let Ok(Value::Object(fields)) = serde_json::from_str::<Value>(raw) else { return };
        self.bridge_heard = Instant::now();
        self.bridge_reloads = 0;
        if self.verbose {
            let mut brief = fields.clone();
            for bulky in ["projects", "recent"] {
                if let Some(count) = brief.get(bulky).and_then(Value::as_array).map(Vec::len) {
                    brief.insert(bulky.to_string(), json!(format!("{count} items")));
                }
            }
            println!("bridge: {}", Value::Object(brief));
        }
        let message = Value::Object(fields);
        self.push_to_panels(&message);

        match message["type"].as_str() {
            Some("state") => {
                self.signed_in = message["auth"].as_bool().unwrap_or(false);
                self.timer = message.get("current").filter(|_| self.signed_in).and_then(Timer::from_json);
                if let Value::Object(fields) = message {
                    self.state.extend(fields);
                }
                self.update_tray();
                if !self.bridge_ready {
                    self.bridge_ready = true;
                    for command in std::mem::take(&mut self.bridge_queue) {
                        self.send_to_bridge(&command);
                    }
                }
            }
            Some("sync") => {
                self.state.insert("sync".into(), message["sync"].clone());
                self.update_tray();
            }
            // A change given up on must be heard of. The day window says so itself when it is up.
            Some("error") if message["lost"] == true => {
                let today_shows = self.today.is_visible() && !self.today.is_minimized();
                if !today_shows {
                    self.notices.push(message["message"].clone());
                    let extra = self.notices.len().saturating_sub(NOTICE_LIMIT);
                    self.notices.drain(..extra);
                    self.show_notices(target);
                }
            }
            _ => {}
        }
    }

    /// Theme colours or the current address from the web app's own pages.
    fn on_page(&mut self, raw: &str) {
        let Ok(message) = serde_json::from_str::<Value>(raw) else { return };
        match message["type"].as_str() {
            Some("theme") if message["theme"].is_object() => {
                if self.verbose {
                    println!("page: theme {}", message["theme"]["background"]);
                }
                let theme = message["theme"].clone();
                let _ = fs::write(&self.theme_file, theme.to_string());
                self.push_to_panels(&json!({ "theme": theme }));
                self.theme = Some(theme);
            }
            Some("location") => {
                if let Some(address) = message["href"].as_str().filter(|href| host_of(href) == APP_HOSTS[0]) {
                    self.site_url = address.to_string();
                }
            }
            _ => {}
        }
    }

    /// A click or a key press in the mini timer or the quick panel.
    fn on_panel(&mut self, raw: &str, target: &EventLoopWindowTarget<UserEvent>) {
        let Ok(message) = serde_json::from_str::<Value>(raw) else { return };
        if self.verbose {
            println!("panel: {message}");
        }
        match message["cmd"].as_str() {
            // A panel page has loaded: give it the theme and whatever the bridge already reported.
            Some("ready") => {
                if let Some(theme) = &self.theme {
                    self.push_to_panels(&json!({ "theme": theme }));
                }
                self.push_settings();
                self.push_to_panels(&json!({ "prefs": self.prefs }));
                if !self.state.is_empty() {
                    self.push_to_panels(&Value::Object(self.state.clone()));
                }
            }
            Some("settings") if message["values"].is_object() => self.apply_settings(&message["values"]),
            // The day window's own layout choices: merged key by key and kept as they are.
            Some("prefs") if message["values"].is_object() => {
                if let (Some(prefs), Some(values)) = (self.prefs.as_object_mut(), message["values"].as_object()) {
                    for (key, value) in values {
                        prefs.insert(key.clone(), value.clone());
                    }
                }
                let _ = fs::write(&self.prefs_file, self.prefs.to_string());
                self.push_to_panels(&json!({ "prefs": self.prefs }));
                self.update_tray(); // a pause shows in the icon's tooltip
            }
            // "Not now": no reminder to track for this many minutes.
            Some("snooze") => {
                let minutes = message["minutes"].as_u64().unwrap_or(60).min(24 * 60);
                self.remind_after = Instant::now() + Duration::from_secs(minutes * 60);
                self.untracked_since = None;
                self.close_quick();
            }
            Some("bridge") if message["payload"].is_object() => self.bridge(message["payload"].clone()),
            Some("drag") => {
                let _ = self.mini.drag_window();
            }
            Some("quick") => self.open_quick(target),
            Some("today") => self.show_today(),
            Some("hideToday") if self.tray.is_some() => self.hide_today(),
            Some("open") => self.show_main(),
            Some("close") => self.close_quick(),
            Some("reload") => {
                if let Some(site) = &self.site {
                    let _ = site.reload();
                }
                self.bridge(json!({ "op": "refresh" }));
            }
            Some("quit") => self.quit(),
            Some("closeTray") => self.close_tray_menu(),
            // The menu lost the focus to another window: it goes away, as a menu does.
            Some("trayBlur")
                if self.tray_opened.elapsed() >= Duration::from_millis(600) && !win::is_foreground(self.tray_menu.hwnd()) =>
            {
                self.close_tray_menu()
            }
            Some("traySize") => {
                if let Some(height) = message["height"].as_f64().filter(|height| (80.0..=900.0).contains(height)) {
                    self.tray_height = height;
                    if self.tray_menu.is_visible() {
                        self.place_tray_menu();
                    }
                }
            }
            // The page lost the keyboard focus. If this window is still the active one, the focus
            // only moved inside it (that happens while the panel opens); otherwise the user went
            // to another window and quick entry gets out of the way.
            Some("blur") if self.quick_open == Some(QuickMode::Entry) && !win::is_foreground(self.quick.hwnd()) => {
                self.close_quick()
            }
            Some("idleDone") => self.idle.answered(),
            Some("noticeDone") => self.notices.clear(),
            Some("todayBlur") if !win::is_foreground(self.today.hwnd()) => self.today_blurred = Some(Instant::now()),
            _ => {}
        }
    }

    /// Hands a state update to the app's own pages. Re-serialized, never pasted raw: parts of it
    /// came from a web page.
    fn push_to_panels(&self, update: &Value) {
        let script = format!("window.__ui&&window.__ui.setState({update})");
        let _ = self.mini_view.evaluate_script(&script);
        let _ = self.quick_view.evaluate_script(&script);
        let _ = self.today_view.evaluate_script(&script);
        let _ = self.tray_view.evaluate_script(&script);
    }

    /// Gives a command to the bridge script. A change carries the moment it was given, so one that
    /// has to wait (for the bridge, or for the network) is still made at that moment.
    fn bridge(&mut self, mut command: Value) {
        let changes = !matches!(command["op"].as_str(), Some("refresh" | "retry"));
        if changes && command["issued"].is_null() {
            command["issued"] = json!(now_ms());
        }
        if self.bridge_ready {
            self.send_to_bridge(&command);
        } else if changes {
            if self.bridge_queue.len() < BRIDGE_QUEUE_LIMIT {
                self.bridge_queue.push(command);
            }
            self.push_to_panels(&json!({ "type": "notice", "message": "Not connected to Toggl yet. Your change will be sent as soon as it is." }));
        } else {
            // Harmless when the page cannot take it, and it wakes a page that can.
            self.send_to_bridge(&command);
        }
    }

    fn send_to_bridge(&self, command: &Value) {
        let script = format!("window.__togglDesktop&&window.__togglDesktop.cmd({command})");
        let _ = self.bridge_view.evaluate_script(&script);
    }

    fn tick(&mut self, target: &EventLoopWindowTarget<UserEvent>) {
        if self.placement_changed {
            self.placement_changed = false;
            self.save_placement();
        }
        // Woken from sleep, or past midnight: what is on screen may be hours or a day old.
        let now = now_ms();
        let day = win::local_time().wDay;
        if now - self.ticked_ms >= SLEPT_AFTER_MS || day != self.ticked_day {
            self.ticked_day = day;
            self.last_poll = Instant::now();
            self.bridge(json!({ "op": "refresh", "full": true }));
        }
        self.ticked_ms = now;
        if self.last_poll.elapsed() >= POLL_EVERY {
            self.last_poll = Instant::now();
            self.bridge(json!({ "op": "refresh" }));
        }
        // The bridge's page failed to load or was lost (no connection at start, for example).
        let silence = if self.bridge_ready { BRIDGE_SILENCE_LIMIT } else { BRIDGE_FIRST_RETRY * (1 << self.bridge_reloads.min(3)) };
        if self.bridge_heard.elapsed() >= silence {
            self.bridge_heard = Instant::now();
            self.bridge_reloads += 1;
            self.bridge_ready = false;
            if self.verbose {
                println!("bridge: silent, reloading its page");
            }
            let sync = json!({ "problem": "offline", "retryAt": 0, "pending": self.bridge_queue.len(), "lastSync": 0 });
            self.push_to_panels(&json!({ "type": "sync", "sync": sync }));
            self.state.insert("sync".into(), sync);
            let _ = self.bridge_view.load_url(BRIDGE_HOST_URL);
        }
        // The window has been in the tray long enough: let go of the web app and its memory.
        if self.site.is_some() && self.site_hidden_since.is_some_and(|since| since.elapsed() >= UNLOAD_SITE_AFTER) {
            self.unload_site();
        }
        self.watch_screen();
        self.watch_idle(target);
        if self.quick_open.is_none() {
            self.show_notices(target);
        }
        self.watch_untracked(target);
        // Safety net for quick entry left open behind another window without the page noticing.
        if self.quick_open == Some(QuickMode::Entry)
            && self.quick.is_visible()
            && self.quick_opened.elapsed() > TICK
            && !win::is_foreground(self.quick.hwnd())
        {
            self.close_quick();
        }
        if self.mini_moved {
            self.mini_moved = false;
            self.mini_state.save(&self.mini_state_file);
        }
        // The elapsed time in the tooltip, the ring round the icon, the progress on the taskbar.
        self.update_tray();
    }

    /// Notices the user leaving with a timer running and asks about that time on return.
    fn watch_idle(&mut self, target: &EventLoopWindowTarget<UserEvent>) {
        let timer = self.timer.as_ref().map(|timer| Running { id: timer.id, start_ms: timer.start_ms });
        let away_after = self.settings.idle_minutes as i64 * 60_000;
        let came_back = self.idle.look(now_ms(), win::idle_seconds() as i64 * 1000, away_after, timer);
        if self.idle.pending().is_none() {
            // Its timer was stopped or changed meanwhile: nothing is left to ask.
            if self.quick_open == Some(QuickMode::Idle) {
                self.close_quick();
            }
            return;
        }
        // Ask now, or as soon as the screen and the quick window are free.
        let free = match self.quick_open {
            None => true,
            Some(QuickMode::Idle) => false,
            Some(_) => came_back,
        };
        if free && !self.screen_busy() {
            self.show_idle_prompt(target, false);
        }
    }

    /// Shows the refused changes not yet seen, once the quick window is free for them: a question
    /// about idle time, or quick entry being typed in, comes first.
    fn show_notices(&mut self, target: &EventLoopWindowTarget<UserEvent>) {
        let free = matches!(self.quick_open, None | Some(QuickMode::Notice));
        if self.notices.is_empty() || !free || self.screen_busy() {
            return;
        }
        let notice = json!({ "messages": self.notices });
        self.show_prompt(target, QuickMode::Notice, &format!("window.__ui&&window.__ui.notice({notice})"), false);
    }

    fn show_idle_prompt(&mut self, target: &EventLoopWindowTarget<UserEvent>, focus: bool) {
        let Some(away) = self.idle.pending() else { return };
        let prompt = json!({ "since": away.since, "id": away.timer.id });
        if self.verbose {
            println!("idle prompt: {prompt}");
        }
        self.show_prompt(target, QuickMode::Idle, &format!("window.__ui&&window.__ui.idle({prompt})"), focus);
    }

    /// Puts one of the prompts into the quick window and shows it, by default without taking the
    /// keyboard away from what the user is doing.
    fn show_prompt(&mut self, target: &EventLoopWindowTarget<UserEvent>, mode: QuickMode, script: &str, focus: bool) {
        // A notice added to one already up keeps its place on screen.
        if !(mode == QuickMode::Notice && self.quick_open == Some(QuickMode::Notice)) {
            self.place_quick(IDLE_PROMPT_SIZE, target);
        }
        let _ = self.quick_view.set_memory_usage_level(MemoryUsageLevel::Normal);
        let _ = self.quick_view.evaluate_script(script);
        self.quick_open = Some(mode);
        self.quick_opened = Instant::now();
        if !self.headless {
            win::show(self.quick.hwnd(), focus);
            if focus {
                self.quick.set_focus();
                let _ = self.quick_view.focus();
            }
        }
    }

    /// Whether a prompt would land in the middle of something, so it should wait.
    fn screen_busy(&self) -> bool {
        match win::screen_use() {
            win::ScreenUse::Free => false,
            win::ScreenUse::FullScreen => self.settings.hide_in_fullscreen,
            win::ScreenUse::Locked => true,
        }
    }

    /// Takes the mini timer off the screen while something fills it, and puts it back after.
    fn watch_screen(&mut self) {
        let tuck = self.settings.hide_in_fullscreen && win::screen_use() == win::ScreenUse::FullScreen;
        if tuck == self.mini_tucked {
            return;
        }
        self.mini_tucked = tuck;
        self.show_mini_as_set();
    }

    fn show_mini_as_set(&self) {
        if self.mini_state.visible && !self.mini_tucked && !self.headless {
            win::show(self.mini.hwnd(), false);
        } else {
            win::hide(self.mini.hwnd());
        }
    }

    /// Reminds the user to track once they have been at the computer for a while with no timer
    /// running and today's goal is not reached yet.
    fn watch_untracked(&mut self, target: &EventLoopWindowTarget<UserEvent>) {
        let remind_after = self.settings.remind_minutes * 60;
        let weekend = matches!(win::local_time().wDayOfWeek, 0 | 6);
        if remind_after == 0
            || !self.signed_in
            || self.timer.is_some()
            || self.planned_now().is_some()
            || (weekend && !self.settings.reminder_weekends)
            || win::idle_seconds() >= AWAY_RESET_SECS
        {
            self.untracked_since = None;
            // The timer is going again, here or on the phone: the reminder has nothing to say.
            if self.quick_open == Some(QuickMode::Reminder) && (self.timer.is_some() || remind_after == 0) {
                self.close_quick();
            }
            return;
        }
        let since = *self.untracked_since.get_or_insert_with(Instant::now);
        let tracked = self.state.get("today").and_then(Value::as_f64).unwrap_or(0.0);
        if since.elapsed().as_secs() < remind_after
            || Instant::now() < self.remind_after
            || self.quick_open.is_some()
            || tracked >= self.goal_seconds() as f64
            || self.screen_busy()
        {
            return;
        }
        // Shown once; ignored or closed, it comes back after the same stretch of untracked time.
        self.untracked_since = None;
        self.remind_after = Instant::now() + Duration::from_secs(remind_after);
        let prompt = json!({ "minutes": since.elapsed().as_secs() / 60 });
        if self.verbose {
            println!("track reminder: {prompt}");
        }
        self.show_prompt(target, QuickMode::Reminder, &format!("window.__ui&&window.__ui.remind({prompt})"), false);
    }

    /// The daily target in seconds: the user's own, else the goal from Toggl, else 7.5 hours.
    fn goal_seconds(&self) -> u64 {
        if self.settings.goal_minutes > 0 {
            return self.settings.goal_minutes * 60;
        }
        self.state.get("goal").and_then(Value::as_u64).filter(|goal| *goal > 0).unwrap_or(27_000)
    }

    /// The settings as the pages show them: the saved ones, the two that live elsewhere (mini
    /// timer, autostart) and which global shortcuts work.
    fn push_settings(&self) {
        let mut settings = self.settings.to_json();
        settings["goal_seconds"] = json!(self.settings.goal_minutes * 60);
        settings["mini"] = json!(self.mini_state.visible);
        settings["autostart"] = json!(win::autostart_enabled(&self.autostart_name));
        settings["hotkeys"] = json!({ "quick": self.hotkeys_work[0], "toggle": self.hotkeys_work[1] });
        self.push_to_panels(&json!({ "settings": settings }));
    }

    /// Changes made on the Settings page: any subset of the settings.
    fn apply_settings(&mut self, values: &Value) {
        if let Some(minutes) = values["goal_minutes"].as_u64() {
            self.settings.goal_minutes = minutes.min(24 * 60);
        }
        if let Some(minutes) = values["idle_minutes"].as_u64() {
            self.settings.idle_minutes = minutes.min(240);
        }
        if let Some(minutes) = values["remind_minutes"].as_u64() {
            self.settings.remind_minutes = minutes.min(600);
            self.untracked_since = None;
        }
        if let Some(weekends) = values["reminder_weekends"].as_bool() {
            self.settings.reminder_weekends = weekends;
        }
        if let Some(hide) = values["hide_in_fullscreen"].as_bool() {
            self.settings.hide_in_fullscreen = hide;
            self.watch_screen();
        }
        if let Some(visible) = values["mini"].as_bool() {
            self.mini_state.visible = visible;
            self.show_mini_as_set();
            self.mini_state.save(&self.mini_state_file);
        }
        if let Some(enabled) = values["autostart"].as_bool() {
            win::set_autostart(&self.autostart_name, enabled, &self.autostart_arguments);
        }
        self.settings.save(&self.settings_file);
        self.push_settings();
    }

    fn open_quick(&mut self, target: &EventLoopWindowTarget<UserEvent>) {
        // An unanswered question about idle time comes first: starting something else over it
        // would lose the moment to cut the timer back to.
        if self.idle.pending().is_some() {
            return self.show_idle_prompt(target, true);
        }
        self.quick_open = Some(QuickMode::Entry);
        self.quick_opened = Instant::now();
        self.place_quick(QUICK_SIZE, target);
        let _ = self.quick_view.set_memory_usage_level(MemoryUsageLevel::Normal);
        let _ = self.quick_view.evaluate_script("window.__ui&&window.__ui.open()");
        self.bridge(json!({ "op": "refresh" }));
        if self.verbose {
            println!("quick: shown");
        }
        if !self.headless {
            win::show(self.quick.hwnd(), true);
            self.quick.set_focus();
            let _ = self.quick_view.focus();
        }
    }

    fn close_quick(&mut self) {
        if self.verbose {
            println!("quick: hidden");
        }
        self.quick_open = None;
        win::hide(self.quick.hwnd());
        let _ = self.quick_view.set_memory_usage_level(MemoryUsageLevel::Low);
    }

    /// Sizes the quick window and puts it in the upper middle of the screen the cursor is on.
    fn place_quick(&self, logical_size: (f64, f64), target: &EventLoopWindowTarget<UserEvent>) {
        let monitors: Vec<MonitorHandle> = target.available_monitors().collect();
        let under_cursor = target.cursor_position().ok().and_then(|cursor| {
            monitors.iter().find(|monitor| {
                let (origin, size) = (monitor.position(), monitor.size());
                cursor.x >= origin.x as f64
                    && cursor.x < origin.x as f64 + size.width as f64
                    && cursor.y >= origin.y as f64
                    && cursor.y < origin.y as f64 + size.height as f64
            })
        });
        let Some(monitor) = under_cursor.cloned().or_else(|| target.primary_monitor()).or_else(|| monitors.first().cloned())
        else {
            return;
        };
        let (origin, size, scale) = (monitor.position(), monitor.size(), monitor.scale_factor());
        let width = (logical_size.0 * scale).round() as u32;
        let height = (logical_size.1 * scale).round() as u32;
        let position = PhysicalPosition::new(
            origin.x + (size.width as i32 - width as i32) / 2,
            origin.y + (size.height as f64 * 0.2) as i32,
        );
        // Moving to a screen with another scale makes the system resize the window, so the move
        // comes first and the size is set once the window is already on the target screen.
        self.quick.set_outer_position(position);
        self.quick.set_inner_size(PhysicalSize::new(width, height));
        self.quick.set_outer_position(position);
    }

    /// Brings up the day view, ready for typing.
    fn show_today(&mut self) {
        let _ = self.today_view.set_memory_usage_level(MemoryUsageLevel::Normal);
        let _ = self.today_view.evaluate_script("window.__ui&&window.__ui.open()");
        self.bridge(json!({ "op": "refresh", "full": true }));
        if self.headless {
            return;
        }
        self.today.set_visible(true);
        if self.today.is_minimized() {
            self.today.set_minimized(false);
        }
        self.today.set_focus();
        let _ = self.today_view.focus();
        self.update_tray();
    }

    fn hide_today(&mut self) {
        self.today_state = WindowState::capture(&self.today, self.today_state);
        if let Some(state) = self.today_state {
            state.save(&self.today_state_file);
        }
        self.today.set_visible(false);
        let _ = self.today_view.set_memory_usage_level(MemoryUsageLevel::Low);
    }

    fn show_main(&mut self) {
        self.site_hidden_since = None;
        self.load_site();
        if self.headless {
            return;
        }
        self.main.set_visible(true);
        if self.main.is_minimized() {
            self.main.set_minimized(false);
        }
        self.main.set_focus();
    }

    fn hide_main(&mut self) {
        self.window_state = WindowState::capture(&self.main, self.window_state);
        if let Some(state) = self.window_state {
            state.save(&self.window_state_file);
        }
        self.main.set_visible(false);
        if self.site.is_some() {
            self.site_hidden_since = Some(Instant::now());
        }
    }

    /// Puts the web app into the main window, at the address the user last had open.
    fn load_site(&mut self) {
        if self.site.is_some() {
            return;
        }
        let background = self
            .theme
            .as_ref()
            .and_then(|theme| parse_hex_color(theme["background"].as_str()?))
            .unwrap_or(DEFAULT_BACKGROUND);
        let (title_proxy, link_proxy, page_proxy, load_proxy) =
            (self.proxy.clone(), self.proxy.clone(), self.proxy.clone(), self.proxy.clone());
        let verbose = self.verbose;
        let site = webview_builder(&mut self.web_context, self.browser_args.as_deref())
            .with_url(&self.site_url)
            .with_background_color(background)
            .with_hotkeys_zoom(true)
            .with_initialization_script(PAGE_JS)
            .with_ipc_handler(move |request| {
                // Only the web app's own pages may report anything.
                if APP_HOSTS.contains(&host_of(&request.uri().to_string()).as_str()) {
                    let _ = page_proxy.send_event(UserEvent::Page(request.into_body()));
                }
            })
            .with_document_title_changed_handler(move |title| {
                let _ = title_proxy.send_event(UserEvent::Title(title));
            })
            .with_on_page_load_handler(move |event, url| {
                if verbose {
                    let stage = match event {
                        PageLoadEvent::Started => "started",
                        PageLoadEvent::Finished => "finished",
                    };
                    println!("load {stage}: {url}");
                }
                if let PageLoadEvent::Finished = event {
                    let _ = load_proxy.send_event(UserEvent::SiteLoaded(url));
                }
            })
            .with_new_window_req_handler(move |url, features| {
                let host = host_of(&url);
                if features.size.is_some() || AUTH_HOSTS.contains(&host.as_str()) {
                    // A sized popup is a sign-in or share dialog: it needs its opener.
                    NewWindowResponse::Allow
                } else if APP_HOSTS.contains(&host.as_str()) {
                    let _ = link_proxy.send_event(UserEvent::Navigate(url));
                    NewWindowResponse::Deny
                } else {
                    win::open_in_browser(&url);
                    NewWindowResponse::Deny
                }
            })
            .build(&self.main);
        match site {
            Ok(site) => {
                if self.verbose {
                    println!("site: loaded");
                }
                self.site = Some(site);
            }
            Err(error) => win::message_box(&format!("Couldn’t open Toggl: {error}")),
        }
    }

    fn unload_site(&mut self) {
        if self.verbose {
            println!("site: unloaded");
        }
        self.site = None;
        self.site_hidden_since = None;
        self.title_shows_running = false;
        self.main.set_title(DEFAULT_TITLE);
    }

    /// The tray menu, opened by a right click on the icon: shown just above the icon (below it
    /// when the taskbar is at the top), inside the screen, with the keyboard focus so that a
    /// click elsewhere closes it.
    fn open_tray_menu(&mut self, anchor: TrayRect) {
        if self.headless {
            return;
        }
        if self.tray_menu.is_visible() {
            return self.close_tray_menu();
        }
        self.tray_anchor = Some(anchor);
        self.tray_opened = Instant::now();
        let _ = self.tray_view.set_memory_usage_level(MemoryUsageLevel::Normal);
        let _ = self.tray_view.evaluate_script("window.__ui&&window.__ui.open()");
        self.bridge(json!({ "op": "refresh" }));
        self.place_tray_menu();
        win::show(self.tray_menu.hwnd(), true);
        self.tray_menu.set_focus();
        let _ = self.tray_view.focus();
    }

    fn place_tray_menu(&self) {
        let Some(anchor) = self.tray_anchor else { return };
        let (icon_x, icon_y) = (anchor.position.x as i32, anchor.position.y as i32);
        let (icon_w, icon_h) = (anchor.size.width as i32, anchor.size.height as i32);
        let monitors: Vec<MonitorHandle> = self.today.available_monitors().collect();
        let Some(monitor) = monitors
            .iter()
            .find(|monitor| {
                let (origin, size) = (monitor.position(), monitor.size());
                icon_x >= origin.x
                    && icon_x < origin.x + size.width as i32
                    && icon_y >= origin.y
                    && icon_y < origin.y + size.height as i32
            })
            .cloned()
            .or_else(|| self.today.primary_monitor())
        else {
            return;
        };
        let (origin, size, scale) = (monitor.position(), monitor.size(), monitor.scale_factor());
        let width = (TRAY_SIZE.0 * scale).round() as i32;
        let height = (self.tray_height * scale).round() as i32;
        let gap = (8.0 * scale).round() as i32;
        let x = (icon_x + icon_w / 2 - width / 2).clamp(origin.x + gap, origin.x + size.width as i32 - width - gap);
        let above = icon_y - height - gap;
        let y = if above >= origin.y + gap { above } else { icon_y + icon_h + gap };
        let position = PhysicalPosition::new(x, y);
        // As with the quick panel: move, size, then move again once on the target screen.
        self.tray_menu.set_outer_position(position);
        self.tray_menu.set_inner_size(PhysicalSize::new(width as u32, height as u32));
        self.tray_menu.set_outer_position(position);
    }

    fn close_tray_menu(&mut self) {
        win::hide(self.tray_menu.hwnd());
        let _ = self.tray_view.set_memory_usage_level(MemoryUsageLevel::Low);
    }

    /// An entry made ahead of time that is going on now (started, ends later) while no timer runs,
    /// as a meeting put in the calendar: the user is working on it.
    fn planned_now(&self) -> Option<Timer> {
        if !self.signed_in || self.timer.is_some() {
            return None;
        }
        let now = now_ms();
        self.state.get("todayEntries")?.as_array()?.iter().find_map(|entry| {
            let stop = entry["stop"].as_i64()?;
            let timer = Timer::from_json(entry)?;
            (timer.start_ms <= now && stop > now).then_some(timer)
        })
    }

    fn update_tray(&mut self) {
        let planned = self.planned_now();
        let Some(tray) = &self.tray else { return };
        let elapsed = |start_ms: i64| {
            let minutes = ((now_ms() - start_ms).max(0) / 60_000) as u64;
            format!("{}:{:02}", minutes / 60, minutes % 60)
        };
        let mut tooltip = match (&self.timer, &planned) {
            _ if !self.signed_in => format!("{DEFAULT_TITLE} — sign in to track"),
            (Some(timer), _) => format!("{} · {}", elapsed(timer.start_ms), shorten(&timer.label, 80)),
            (None, Some(entry)) => format!("{} · {} (planned)", elapsed(entry.start_ms), shorten(&entry.label, 70)),
            (None, None) => match self.prefs["paused"]["entry"]["description"].as_str() {
                Some(task) => format!("{DEFAULT_TITLE} — paused: {}", shorten(if task.is_empty() { NO_DESCRIPTION } else { task }, 70)),
                None => format!("{DEFAULT_TITLE} — no timer running"),
            },
        };
        if self.state.get("sync").is_some_and(|sync| sync["problem"].is_string()) {
            tooltip.push_str(" (offline)");
        }
        if self.tray_tooltip_shown.as_deref() != Some(&tooltip) {
            self.tray_tooltip_shown = Some(tooltip.clone());
            let _ = tray.set_tooltip(Some(tooltip));
        }

        // The day: hours tracked on the tray icon, progress against the goal on the taskbar buttons.
        let working = self.timer.is_some() || planned.is_some();
        let share = self.day_share();
        let done = share >= 1.0;
        let hours = (self.tracked_today() / 3600.0).floor() as u32;
        let shown = (working, hours, done);
        if self.tray_icon_shown != Some(shown) {
            self.tray_icon_shown = Some(shown);
            let _ = tray.set_icon(Some(tray_image(working, self.signed_in.then_some((hours, done)))));
        }
        if let Some(taskbar) = &self.taskbar {
            // Green while time is being tracked or once the goal is met, yellow while nothing runs.
            let state = match () {
                _ if !self.signed_in => win::TaskbarProgress::None,
                _ if working || done => win::TaskbarProgress::Normal,
                _ => win::TaskbarProgress::Paused,
            };
            let steps = (share.clamp(0.0, 1.0) * 1000.0).round() as u64;
            let bar_state = (state, if state == win::TaskbarProgress::None { 0 } else { steps }, self.today.is_visible(), self.main.is_visible());
            if self.taskbar_shown != Some(bar_state) {
                self.taskbar_shown = Some(bar_state);
                for window in [&self.today, &self.main] {
                    if window.is_visible() {
                        taskbar.set(window.hwnd(), state, share);
                    }
                }
            }
        }
    }

    /// Seconds tracked today, the running timer included. One left running overnight counts
    /// from midnight only: it would otherwise fill the day's goal at its first second.
    fn tracked_today(&self) -> f64 {
        let finished = self.state.get("today").and_then(Value::as_f64).unwrap_or(0.0);
        // The bridge's midnight: counted by the calendar, so right on a day the clocks change.
        let midnight = self.state.get("dayStart").and_then(Value::as_i64).unwrap_or(0);
        let running = self.timer.as_ref().map_or(0.0, |timer| (now_ms() - timer.start_ms.max(midnight)).max(0) as f64 / 1000.0);
        // `today` counts up to the moment it was sent: a planned entry going on now adds the time since.
        let since = self.state.get("todayAt").and_then(Value::as_i64).unwrap_or_else(now_ms).max(midnight);
        let planned = if self.timer.is_some() {
            0.0
        } else {
            self.state.get("todayEntries").and_then(Value::as_array).map_or(0.0, |entries| {
                entries
                    .iter()
                    .filter_map(|entry| Some((entry["start"].as_i64()?, entry["stop"].as_i64()?)))
                    .map(|(start, stop)| (now_ms().min(stop) - start.max(since)).max(0) as f64 / 1000.0)
                    .sum()
            })
        };
        finished + running + planned
    }

    /// Today's tracked time as a share of the daily goal (more than 1 past it).
    fn day_share(&self) -> f64 {
        let goal = self.goal_seconds() as f64;
        if goal > 0.0 { self.tracked_today() / goal } else { 0.0 }
    }

    /// Where Today and the main window are, kept for the next start.
    fn save_placement(&mut self) {
        self.window_state = WindowState::capture(&self.main, self.window_state);
        if let Some(state) = self.window_state {
            state.save(&self.window_state_file);
        }
        self.today_state = WindowState::capture(&self.today, self.today_state);
        if let Some(state) = self.today_state {
            state.save(&self.today_state_file);
        }
    }

    fn quit(&mut self) {
        self.save_placement();
        self.mini_state.save(&self.mini_state_file);
        self.tray.take(); // removes the icon from the tray right away
        self.quitting = true;
    }
}

impl Timer {
    fn from_json(entry: &Value) -> Option<Self> {
        Some(Self { id: entry["id"].as_i64()?, start_ms: entry["start"].as_i64()?, label: entry_label(entry) })
    }
}

const NO_DESCRIPTION: &str = "(no description)";

/// "Description — Project", with a stand-in when the entry has no description.
fn entry_label(entry: &Value) -> String {
    let description = entry["description"].as_str().filter(|text| !text.is_empty()).unwrap_or(NO_DESCRIPTION);
    match entry["project_name"].as_str().filter(|name| !name.is_empty()) {
        Some(project) => format!("{description} — {project}"),
        None => description.to_string(),
    }
}

fn shorten(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let mut short: String = text.chars().take(max_chars - 1).collect();
    short.push('…');
    short
}

/// "#1B1B1B" as an opaque colour.
fn parse_hex_color(text: &str) -> Option<(u8, u8, u8, u8)> {
    let hex = text.trim().strip_prefix('#').filter(|hex| hex.len() == 6)?;
    let channel = |at: usize| u8::from_str_radix(hex.get(at..at + 2)?, 16).ok();
    Some((channel(0)?, channel(2)?, channel(4)?, 255))
}

/// A small borderless always-on-top window that stays out of the taskbar.
fn panel_window(title: &str, logical_size: (f64, f64)) -> WindowBuilder {
    WindowBuilder::new()
        .with_title(title)
        .with_visible(false)
        .with_decorations(false)
        .with_resizable(false)
        .with_always_on_top(true)
        .with_skip_taskbar(true)
        .with_focused(false)
        .with_inner_size(LogicalSize::new(logical_size.0, logical_size.1))
}

/// What wry hands WebView2 when given no arguments of its own. Any arguments replace these, so
/// they are repeated in front of ours.
const WRY_BROWSER_ARGS: &str =
    "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --autoplay-policy=no-user-gesture-required";

/// A webview builder on the shared context. All webviews share one WebView2 browser process,
/// which refuses a webview whose arguments differ from the ones it was started with.
fn webview_builder<'a>(context: &'a mut WebContext, browser_args: Option<&str>) -> WebViewBuilder<'a> {
    let builder = WebViewBuilder::new_with_web_context(context);
    match browser_args {
        Some(args) => builder.with_additional_browser_args(args),
        None => builder,
    }
}

/// A webview with one of the app's own pages; whatever the page posts arrives as `UserEvent::Panel`.
fn build_panel(
    window: &Window,
    context: &mut WebContext,
    browser_args: Option<&str>,
    html: &str,
    proxy: &EventLoopProxy<UserEvent>,
) -> wry::Result<WebView> {
    let proxy = proxy.clone();
    let page = html.replace("/*SHARED_CSS*/", &SHARED_CSS.concat()).replace("/*SHARED_JS*/", SHARED_JS);
    webview_builder(context, browser_args)
        .with_html(page)
        // wry focuses every new webview unless told not to, and the last one built sits in a
        // hidden window: a start in the tray would send the user's typing there. Windows that
        // are shown take the focus themselves.
        .with_focused(false)
        .with_background_color(DEFAULT_BACKGROUND)
        .with_default_context_menus(false)
        .with_browser_accelerator_keys(false)
        // These pages are the app itself: nothing may replace them. Without this, a link or a
        // file dropped onto a panel would open in its place until the app was restarted.
        .with_navigation_handler(|url| url.starts_with("data:") || url.starts_with("about:"))
        .with_new_window_req_handler(|_, _| NewWindowResponse::Deny)
        .with_drag_drop_handler(|_| true)
        .with_ipc_handler(move |request| {
            let _ = proxy.send_event(UserEvent::Panel(request.into_body()));
        })
        .build(window)
}

/// The hidden page on the Toggl origin that runs the bridge script.
fn build_bridge(
    window: &Window,
    context: &mut WebContext,
    browser_args: Option<&str>,
    proxy: &EventLoopProxy<UserEvent>,
) -> wry::Result<WebView> {
    let proxy = proxy.clone();
    webview_builder(context, browser_args)
        .with_url(BRIDGE_HOST_URL)
        .with_focused(false)
        .with_initialization_script(BRIDGE_JS)
        .with_ipc_handler(move |request| {
            // Timer state is accepted only from the Toggl origin itself.
            if host_of(&request.uri().to_string()) == APP_HOSTS[0] {
                let _ = proxy.send_event(UserEvent::Bridge(request.into_body()));
            }
        })
        .build(window)
}

/// Sends tray clicks, menu picks, hotkeys and "show yourself" signals into the event loop.
fn forward_events(proxy: &EventLoopProxy<UserEvent>, instance: win::InstanceSignal) {
    let tray_proxy = proxy.clone();
    TrayIconEvent::set_event_handler(Some(move |event| {
        let _ = tray_proxy.send_event(UserEvent::Tray(event));
    }));
    let hotkey_proxy = proxy.clone();
    GlobalHotKeyEvent::set_event_handler(Some(move |event: GlobalHotKeyEvent| {
        if event.state() == HotKeyState::Pressed {
            let _ = hotkey_proxy.send_event(UserEvent::Hotkey(event.id()));
        }
    }));
    let show_proxy = proxy.clone();
    thread::spawn(move || {
        while instance.wait() {
            if show_proxy.send_event(UserEvent::Show).is_err() {
                break;
            }
        }
    });
}

/// The tray icon at the tray's own size: the hours tracked today on a disc (`day`: hours, goal met).
/// Signed out: the plain logo, greyed.
fn tray_image(running: bool, day: Option<(u32, bool)>) -> TrayImage {
    let size = win::small_icon_size();
    let pixels = match day {
        Some((hours, done)) => hours_icon(size, running, hours, done),
        None => icon::render(size, running),
    };
    TrayImage::from_rgba(pixels, size, size).expect("icon size matches its buffer")
}

/// A number of hours drawn on the tray disc. One digit fills most of it; two are set smaller.
fn hours_icon(size: u32, working: bool, hours: u32, done: bool) -> Vec<u8> {
    const SCALE: u32 = 6; // drawn this much finer, then smoothed down
    let text = hours.min(99).to_string();
    let em = if text.len() == 1 { 0.84 } else { 0.66 };
    icon::render_number(size, working, done, &win::text_mask(&text, size * SCALE, em), SCALE)
}

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |since| since.as_millis() as i64)
}

/// The web app puts the running entry's duration first in the page title ("15:34 min - ...").
fn shows_running_timer(title: &str) -> bool {
    title.starts_with(|c: char| c.is_ascii_digit()) && title.chars().take(6).any(|c| c == ':')
}

fn host_of(url: &str) -> String {
    let rest = url.split_once("://").map_or("", |(_, rest)| rest);
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    let host = authority.rsplit('@').next().unwrap_or("");
    host.split(':').next().unwrap_or("").to_ascii_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_is_taken_from_the_authority() {
        assert_eq!(host_of("https://track.toggl.com/timer?x=1"), "track.toggl.com");
        assert_eq!(host_of("https://Accounts.Google.com:443/o/oauth2"), "accounts.google.com");
        assert_eq!(host_of("https://user@evil.example/track.toggl.com"), "evil.example");
        assert_eq!(host_of("about:blank"), "");
    }

    #[test]
    fn running_timer_is_read_from_the_title() {
        assert!(shows_running_timer("15:34 min - 469 - Jupiter - Design Support • Toggl Track"));
        assert!(shows_running_timer("1:02:09 - Design • Toggl Track"));
        assert!(!shows_running_timer("Toggl Track"));
        assert!(!shows_running_timer("Login | Toggl Track"));
        assert!(!shows_running_timer("2026 report: Toggl Track"));
    }

    #[test]
    fn timer_is_read_from_the_bridge_state() {
        let entry = json!({ "id": 42, "start": 1_795_000_000_000_i64, "description": "Design", "project_name": "Jupiter" });
        let timer = Timer::from_json(&entry).expect("entry parses");
        assert_eq!((timer.id, timer.start_ms, timer.label.as_str()), (42, 1_795_000_000_000, "Design — Jupiter"));
        assert_eq!(entry_label(&json!({ "description": "" })), "(no description)");
        assert!(Timer::from_json(&json!(null)).is_none());
    }

    #[test]
    fn long_labels_are_cut_on_a_character_boundary() {
        assert_eq!(shorten("короткий", 20), "короткий");
        assert_eq!(shorten("очень длинное описание", 6), "очень…");
    }

    #[test]
    fn theme_background_is_parsed() {
        assert_eq!(parse_hex_color("#1B1B1B"), Some((27, 27, 27, 255)));
        assert_eq!(parse_hex_color(" #fafafa "), Some((250, 250, 250, 255)));
        assert_eq!(parse_hex_color("rgb(1, 2, 3)"), None);
        assert_eq!(parse_hex_color("#ёёё"), None);
    }

    #[test]
    fn window_state_survives_a_round_trip() {
        let path = env::temp_dir().join(format!("toggl-desktop-test-{}.txt", std::process::id()));
        WindowState { x: -1200, y: 40, w: 1300, h: 900, maximized: true }.save(&path);
        let loaded = WindowState::load(&path).expect("state loads");
        assert_eq!((loaded.x, loaded.y, loaded.w, loaded.h, loaded.maximized), (-1200, 40, 1300, 900, true));

        MiniState { position: Some((-300, 900)), visible: false }.save(&path);
        let mini = MiniState::load(&path);
        let _ = fs::remove_file(&path);
        assert_eq!((mini.position, mini.visible), (Some((-300, 900)), false));
    }

    #[test]
    fn icon_has_the_requested_size_and_both_states_differ() {
        let (idle, running) = (icon::render(32, false), icon::render(32, true));
        assert_eq!(idle.len(), 32 * 32 * 4);
        assert_ne!(idle, running);
        assert_eq!(idle[3], 0, "the corner is transparent");
    }

    #[test]
    fn the_tray_icon_shows_the_hours() {
        let size = 20;
        let (working, idle, done) = (hours_icon(size, true, 3, false), hours_icon(size, false, 3, false), hours_icon(size, true, 8, true));
        assert_eq!(working.len(), (size * size * 4) as usize);
        assert_eq!(working[3], 0, "the corner is transparent");
        assert_ne!(hours_icon(size, true, 3, false), hours_icon(size, true, 4, false), "each hour looks different");
        let at = |x: u32, y: u32| ((y * size + x) * 4) as usize;
        // Near the rim: the disc's own colour, clear of the digit.
        let rim = at(10, 1);
        assert!(working[rim] > 200 && working[rim] > working[rim + 1], "pink while working");
        assert_eq!(idle[rim], idle[rim + 2], "grey when nothing is tracked");
        assert!(done[rim + 1] > done[rim], "green once the goal is met");
        // The digit is dark ink in the middle of the disc.
        let ink = (0..size * size).map(|i| working[(i * 4) as usize] as u32).min().unwrap();
        assert!(ink < 90, "the number is drawn");
        if let Ok(dir) = std::env::var("ICON_PREVIEW") {
            for s in [16u32, 20, 24, 32] {
                for (name, working, hours, done) in [("work", true, 3, false), ("idle", false, 5, false), ("done", true, 8, true), ("two", true, 10, true), ("zero", true, 0, false)] {
                    std::fs::write(format!("{dir}/hours-{s}-{name}.rgba"), hours_icon(s, working, hours, done)).unwrap();
                }
            }
        }
    }
}
