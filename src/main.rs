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
use tray_icon::{
    menu::{CheckMenuItem, Menu, MenuEvent, MenuItem, PredefinedMenuItem},
    Icon as TrayImage, MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent,
};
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
const IDLE_PROMPT_SIZE: (f64, f64) = (440.0, 240.0);
/// Wide and low by default: the day strip across the top, the list beside the timer bar.
const TODAY_SIZE: (f64, f64) = (1240.0, 600.0);
/// Toggl's dark background, used until the web app reports its real theme.
const DEFAULT_BACKGROUND: (u8, u8, u8, u8) = (27, 27, 27, 255);

const TICK: Duration = Duration::from_secs(5);
const POLL_EVERY: Duration = Duration::from_secs(30);
/// How long the web app stays loaded after its window was closed to the tray.
const UNLOAD_SITE_AFTER: Duration = Duration::from_secs(30);
/// The bridge answers every poll; this much silence means its page is gone (no connection).
const BRIDGE_SILENCE_LIMIT: Duration = Duration::from_secs(90);
/// This long without input means the user is not at the computer: no reminder to track.
const AWAY_RESET_SECS: u64 = 5 * 60;
/// Input within this many seconds means the user is back at the computer.
const BACK_WITHIN_SECS: u64 = 20;

enum UserEvent {
    Tray(TrayIconEvent),
    Menu(MenuEvent),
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
    /// Time at the computer with no timer running before a reminder; 0 = no reminders.
    remind_minutes: u64,
}

impl Settings {
    fn load(path: &PathBuf) -> Self {
        let saved = fs::read_to_string(path).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok());
        let number = |key: &str, default: u64| saved.as_ref().and_then(|value| value[key].as_u64()).unwrap_or(default);
        Self { goal_minutes: number("goal_minutes", 0), idle_minutes: number("idle_minutes", 5), remind_minutes: number("remind_minutes", 15) }
    }

    fn save(&self, path: &PathBuf) {
        let value = json!({ "goal_minutes": self.goal_minutes, "idle_minutes": self.idle_minutes, "remind_minutes": self.remind_minutes });
        let _ = fs::write(path, value.to_string());
    }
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

    mini: Window,
    mini_view: WebView,
    quick: Window,
    quick_view: WebView,
    /// The quick window shows the idle prompt, which must not close when it loses focus.
    quick_is_prompt: bool,
    quick_opened: Instant,

    tray: Option<TrayIcon>,
    item_today: MenuItem,
    item_toggle: MenuItem,
    item_quick: MenuItem,
    item_mini: CheckMenuItem,
    item_open: MenuItem,
    item_reload: MenuItem,
    item_autostart: CheckMenuItem,
    item_quit: MenuItem,
    _hotkeys: Option<GlobalHotKeyManager>,
    hotkey_quick: u32,
    hotkey_toggle: u32,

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
    /// The most recent finished entry, which "continue" would start again.
    last_label: Option<String>,
    tray_shows_running: bool,
    title_shows_running: bool,
    /// When the user walked away with a timer running (ms since the epoch).
    away_since: Option<i64>,
    settings: Settings,
    settings_file: PathBuf,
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
        Some(s) if s.is_on_screen(&monitors) => {
            builder.with_inner_size(PhysicalSize::new(s.w, s.h)).with_position(PhysicalPosition::new(s.x, s.y))
        }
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
    let mini = panel_window("Toggl — мини-таймер", MINI_SIZE).build(&event_loop).expect("failed to create the mini timer");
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
    let quick = panel_window("Toggl — быстрый ввод", QUICK_SIZE).build(&event_loop).expect("failed to create the quick panel");
    win::round_corners(mini.hwnd());
    win::round_corners(quick.hwnd());
    let bridge_window = WindowBuilder::new()
        .with_title("Toggl — bridge")
        .with_visible(false)
        .with_decorations(false)
        .with_skip_taskbar(true)
        .with_inner_size(LogicalSize::new(200.0, 100.0))
        .build(&event_loop)
        .expect("failed to create the bridge window");

    let mut web_context = WebContext::new(Some(data_dir.join("webview")));
    let views = build_bridge(&bridge_window, &mut web_context, &proxy).and_then(|bridge_view| {
        let mini_view = build_panel(&mini, &mut web_context, MINI_HTML, &proxy)?;
        let quick_view = build_panel(&quick, &mut web_context, QUICK_HTML, &proxy)?;
        let today_view = build_panel(&today, &mut web_context, TODAY_HTML, &proxy)?;
        Ok((bridge_view, mini_view, quick_view, today_view))
    });
    let (bridge_view, mini_view, quick_view, today_view) = match views {
        Ok(views) => views,
        Err(error) => {
            win::message_box(&format!(
                "Не удалось запустить WebView2: {error}\n\nУстановите Microsoft Edge WebView2 Runtime и запустите приложение снова."
            ));
            return;
        }
    };
    // Pages nobody is looking at give their memory back to the system.
    let _ = bridge_view.set_memory_usage_level(MemoryUsageLevel::Low);
    let _ = quick_view.set_memory_usage_level(MemoryUsageLevel::Low);
    let _ = today_view.set_memory_usage_level(MemoryUsageLevel::Low);

    // Tray. Without its icon nothing could bring a hidden window back, so closing then quits.
    let autostart_name = format!("TogglDesktop{suffix}");
    let item_today = MenuItem::new("Сегодня", true, None);
    let item_toggle = MenuItem::new("Таймер не идёт", false, None);
    let item_quick = MenuItem::new("Быстрый ввод (Ctrl+Alt+Space)", true, None);
    let item_mini = CheckMenuItem::new("Мини-таймер поверх окон", true, mini_state.visible, None);
    let item_open = MenuItem::new("Открыть сайт Toggl", true, None);
    let item_reload = MenuItem::new("Обновить данные", true, None);
    let item_autostart =
        CheckMenuItem::new("Запускать вместе с Windows", true, win::autostart_enabled(&autostart_name), None);
    let item_quit = MenuItem::new("Выход", true, None);
    let tray = if headless {
        None
    } else {
        let menu = Menu::new();
        let _ = menu.append_items(&[
            &item_today,
            &PredefinedMenuItem::separator(),
            &item_toggle,
            &item_quick,
            &PredefinedMenuItem::separator(),
            &item_mini,
            &item_open,
            &item_reload,
            &PredefinedMenuItem::separator(),
            &item_autostart,
            &PredefinedMenuItem::separator(),
            &item_quit,
        ]);
        TrayIconBuilder::new()
            .with_menu(Box::new(menu))
            .with_menu_on_left_click(false)
            .with_tooltip(DEFAULT_TITLE)
            .with_icon(tray_image(false))
            .build()
            .ok()
    };

    // Global hotkeys. A combination another program already holds is simply not registered.
    let hotkey_quick = HotKey::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::Space);
    let hotkey_toggle = HotKey::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::KeyS);
    let hotkeys = if headless { None } else { GlobalHotKeyManager::new().ok() };
    if let Some(manager) = &hotkeys {
        for hotkey in [hotkey_quick, hotkey_toggle] {
            if let Err(error) = manager.register(hotkey) {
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
        mini,
        mini_view,
        quick,
        quick_view,
        quick_is_prompt: false,
        quick_opened: Instant::now(),
        tray,
        item_today,
        item_toggle,
        item_quick,
        item_mini,
        item_open,
        item_reload,
        item_autostart,
        item_quit,
        _hotkeys: hotkeys,
        hotkey_quick: hotkey_quick.id(),
        hotkey_toggle: hotkey_toggle.id(),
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
        last_label: None,
        tray_shows_running: false,
        title_shows_running: false,
        away_since: None,
        settings: Settings::load(&settings_file),
        settings_file,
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
                if self.today.is_visible() && !self.today.is_minimized() {
                    self.hide_today();
                } else {
                    self.show_today();
                }
            }
            UserEvent::Tray(_) => {}
            UserEvent::Menu(event) => self.on_menu(event, target),
            UserEvent::Hotkey(id) if id == self.hotkey_quick => self.open_quick(target),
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
            UserEvent::Bridge(raw) => self.on_bridge(&raw),
            UserEvent::Page(raw) => self.on_page(&raw),
            // Arriving in the web app proper usually means a login just succeeded.
            UserEvent::SiteLoaded(url) if host_of(&url) == APP_HOSTS[0] => self.bridge(json!({ "op": "refresh" })),
            UserEvent::SiteLoaded(_) => {}
            UserEvent::Panel(raw) => self.on_panel(&raw, target),
        }
    }

    fn on_menu(&mut self, event: MenuEvent, target: &EventLoopWindowTarget<UserEvent>) {
        let id = &event.id;
        if id == self.item_today.id() {
            self.show_today();
        } else if id == self.item_toggle.id() {
            self.bridge(json!({ "op": "toggle" }));
        } else if id == self.item_quick.id() {
            self.open_quick(target);
        } else if id == self.item_mini.id() {
            self.mini_state.visible = self.item_mini.is_checked();
            if self.mini_state.visible {
                win::show(self.mini.hwnd(), false);
            } else {
                win::hide(self.mini.hwnd());
            }
            self.mini_state.save(&self.mini_state_file);
            self.push_settings();
        } else if id == self.item_open.id() {
            self.show_main();
        } else if id == self.item_reload.id() {
            if let Some(site) = &self.site {
                let _ = site.reload();
            }
            self.bridge(json!({ "op": "refresh" }));
        } else if id == self.item_autostart.id() {
            win::set_autostart(&self.autostart_name, self.item_autostart.is_checked(), &self.autostart_arguments);
            self.item_autostart.set_checked(win::autostart_enabled(&self.autostart_name));
            self.push_settings();
        } else if id == self.item_quit.id() {
            self.quit();
        }
    }

    /// Timer state or an error from the bridge script: relay it to the panels and the tray.
    fn on_bridge(&mut self, raw: &str) {
        let Ok(Value::Object(fields)) = serde_json::from_str::<Value>(raw) else { return };
        self.bridge_heard = Instant::now();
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

        if message["type"] == "state" {
            self.signed_in = message["auth"].as_bool().unwrap_or(false);
            self.timer = message.get("current").filter(|_| self.signed_in).and_then(Timer::from_json);
            self.last_label = message["recent"].get(0).map(entry_label);
            if let Value::Object(fields) = message {
                self.state.extend(fields);
            }
            self.update_tray();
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
                if !self.state.is_empty() {
                    self.push_to_panels(&Value::Object(self.state.clone()));
                }
            }
            Some("settings") if message["values"].is_object() => self.apply_settings(&message["values"]),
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
            // The page lost the keyboard focus. If this window is still the active one, the focus
            // only moved inside it (that happens while the panel opens); otherwise the user went
            // to another window and quick entry gets out of the way.
            Some("blur") if !self.quick_is_prompt && !win::is_foreground(self.quick.hwnd()) => self.close_quick(),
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
    }

    /// Sends a command to the bridge script.
    fn bridge(&self, command: Value) {
        let script = format!("window.__togglDesktop&&window.__togglDesktop.cmd({command})");
        let _ = self.bridge_view.evaluate_script(&script);
    }

    fn tick(&mut self, target: &EventLoopWindowTarget<UserEvent>) {
        if self.last_poll.elapsed() >= POLL_EVERY {
            self.last_poll = Instant::now();
            self.bridge(json!({ "op": "refresh" }));
        }
        // The bridge's page failed to load or was lost (no connection at start, for example).
        if self.bridge_heard.elapsed() >= BRIDGE_SILENCE_LIMIT {
            self.bridge_heard = Instant::now();
            if self.verbose {
                println!("bridge: silent, reloading its page");
            }
            self.push_to_panels(&json!({ "type": "error", "message": "Cannot reach Toggl Track" }));
            let _ = self.bridge_view.load_url(BRIDGE_HOST_URL);
        }
        // The window has been in the tray long enough: let go of the web app and its memory.
        if self.site.is_some() && self.site_hidden_since.is_some_and(|since| since.elapsed() >= UNLOAD_SITE_AFTER) {
            self.unload_site();
        }
        self.watch_idle(target);
        self.watch_untracked(target);
        // Safety net for quick entry left open behind another window without the page noticing.
        if !self.quick_is_prompt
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
        if self.timer.is_some() {
            self.update_tray(); // keeps the elapsed time in the tooltip current
        }
    }

    /// Notices the user leaving with a timer running and asks about that time on return.
    fn watch_idle(&mut self, target: &EventLoopWindowTarget<UserEvent>) {
        let away_after = self.settings.idle_minutes * 60;
        if away_after == 0 {
            self.away_since = None;
            return;
        }
        let idle = win::idle_seconds();
        match self.away_since {
            None => {
                if self.timer.is_some() && idle >= away_after {
                    self.away_since = Some(now_ms() - idle as i64 * 1000);
                }
            }
            Some(since) if idle < BACK_WITHIN_SECS => {
                self.away_since = None;
                // Only if the same timer is still running and was started before the user left.
                if let Some(timer) = self.timer.as_ref().filter(|timer| timer.start_ms < since) {
                    let prompt = json!({ "since": since, "id": timer.id });
                    if self.verbose {
                        println!("idle prompt: {prompt}");
                    }
                    self.place_quick(IDLE_PROMPT_SIZE, target);
                    let _ = self.quick_view.set_memory_usage_level(MemoryUsageLevel::Normal);
                    let _ = self.quick_view.evaluate_script(&format!("window.__ui&&window.__ui.idle({prompt})"));
                    self.quick_is_prompt = true;
                    if !self.headless {
                        win::show(self.quick.hwnd(), false);
                    }
                }
            }
            Some(_) => {}
        }
    }

    /// Reminds the user to track once they have been at the computer for a while with no timer
    /// running and today's goal is not reached yet.
    fn watch_untracked(&mut self, target: &EventLoopWindowTarget<UserEvent>) {
        let remind_after = self.settings.remind_minutes * 60;
        if remind_after == 0 || !self.signed_in || self.timer.is_some() || win::idle_seconds() >= AWAY_RESET_SECS {
            self.untracked_since = None;
            return;
        }
        let since = *self.untracked_since.get_or_insert_with(Instant::now);
        let tracked = self.state.get("today").and_then(Value::as_f64).unwrap_or(0.0);
        if since.elapsed().as_secs() < remind_after
            || Instant::now() < self.remind_after
            || self.quick.is_visible()
            || tracked >= self.goal_seconds() as f64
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
        self.place_quick(IDLE_PROMPT_SIZE, target);
        let _ = self.quick_view.set_memory_usage_level(MemoryUsageLevel::Normal);
        let _ = self.quick_view.evaluate_script(&format!("window.__ui&&window.__ui.remind({prompt})"));
        self.quick_is_prompt = true;
        if !self.headless {
            win::show(self.quick.hwnd(), false);
        }
    }

    /// The daily target in seconds: the user's own, else the goal from Toggl, else 7.5 hours.
    fn goal_seconds(&self) -> u64 {
        if self.settings.goal_minutes > 0 {
            return self.settings.goal_minutes * 60;
        }
        self.state.get("goal").and_then(Value::as_u64).filter(|goal| *goal > 0).unwrap_or(27_000)
    }

    /// The settings as the pages show them, with the two that live elsewhere (mini timer, autostart).
    fn push_settings(&self) {
        self.push_to_panels(&json!({ "settings": {
            "goal_seconds": self.settings.goal_minutes * 60,
            "idle_minutes": self.settings.idle_minutes,
            "remind_minutes": self.settings.remind_minutes,
            "mini": self.mini_state.visible,
            "autostart": win::autostart_enabled(&self.autostart_name),
        } }));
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
        if let Some(visible) = values["mini"].as_bool() {
            self.mini_state.visible = visible;
            self.item_mini.set_checked(visible);
            if visible && !self.headless {
                win::show(self.mini.hwnd(), false);
            } else {
                win::hide(self.mini.hwnd());
            }
            self.mini_state.save(&self.mini_state_file);
        }
        if let Some(enabled) = values["autostart"].as_bool() {
            win::set_autostart(&self.autostart_name, enabled, &self.autostart_arguments);
            self.item_autostart.set_checked(win::autostart_enabled(&self.autostart_name));
        }
        self.settings.save(&self.settings_file);
        self.push_settings();
    }

    fn open_quick(&mut self, target: &EventLoopWindowTarget<UserEvent>) {
        self.quick_is_prompt = false;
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
        self.quick_is_prompt = false;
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
        self.bridge(json!({ "op": "refresh" }));
        if self.headless {
            return;
        }
        self.today.set_visible(true);
        if self.today.is_minimized() {
            self.today.set_minimized(false);
        }
        self.today.set_focus();
        let _ = self.today_view.focus();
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
        let site = WebViewBuilder::new_with_web_context(&mut self.web_context)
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
            Err(error) => win::message_box(&format!("Не удалось открыть Toggl: {error}")),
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

    fn update_tray(&mut self) {
        let (toggle_text, toggle_enabled) = match (&self.timer, &self.last_label) {
            _ if !self.signed_in => ("Войдите в Toggl в главном окне".to_string(), false),
            (Some(timer), _) => (format!("Остановить: {}", shorten(&timer.label, 44)), true),
            (None, Some(last)) => (format!("Продолжить: {}", shorten(last, 44)), true),
            (None, None) => ("Таймер не идёт".to_string(), false),
        };
        self.item_toggle.set_text(format!("{toggle_text}{}", if toggle_enabled { "  (Ctrl+Alt+S)" } else { "" }));
        self.item_toggle.set_enabled(toggle_enabled);

        let Some(tray) = &self.tray else { return };
        let tooltip = match &self.timer {
            _ if !self.signed_in => format!("{DEFAULT_TITLE} — нужно войти"),
            Some(timer) => {
                let minutes = ((now_ms() - timer.start_ms).max(0) / 60_000) as u64;
                format!("{}:{:02} · {}", minutes / 60, minutes % 60, shorten(&timer.label, 90))
            }
            None => format!("{DEFAULT_TITLE} — таймер не идёт"),
        };
        let _ = tray.set_tooltip(Some(tooltip));
        let running = self.timer.is_some();
        if running != self.tray_shows_running {
            self.tray_shows_running = running;
            let _ = tray.set_icon(Some(tray_image(running)));
        }
    }

    fn quit(&mut self) {
        self.window_state = WindowState::capture(&self.main, self.window_state);
        if let Some(state) = self.window_state {
            state.save(&self.window_state_file);
        }
        self.today_state = WindowState::capture(&self.today, self.today_state);
        if let Some(state) = self.today_state {
            state.save(&self.today_state_file);
        }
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

/// "Description — Project", with a stand-in when the entry has no description.
fn entry_label(entry: &Value) -> String {
    let description = entry["description"].as_str().filter(|text| !text.is_empty()).unwrap_or("(без описания)");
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

/// A webview with one of the app's own pages; whatever the page posts arrives as `UserEvent::Panel`.
fn build_panel(
    window: &Window,
    context: &mut WebContext,
    html: &str,
    proxy: &EventLoopProxy<UserEvent>,
) -> wry::Result<WebView> {
    let proxy = proxy.clone();
    let page = html.replace("/*SHARED_CSS*/", &SHARED_CSS.concat()).replace("/*SHARED_JS*/", SHARED_JS);
    WebViewBuilder::new_with_web_context(context)
        .with_html(page)
        .with_background_color(DEFAULT_BACKGROUND)
        .with_default_context_menus(false)
        .with_browser_accelerator_keys(false)
        .with_ipc_handler(move |request| {
            let _ = proxy.send_event(UserEvent::Panel(request.into_body()));
        })
        .build(window)
}

/// The hidden page on the Toggl origin that runs the bridge script.
fn build_bridge(window: &Window, context: &mut WebContext, proxy: &EventLoopProxy<UserEvent>) -> wry::Result<WebView> {
    let proxy = proxy.clone();
    WebViewBuilder::new_with_web_context(context)
        .with_url(BRIDGE_HOST_URL)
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
    let menu_proxy = proxy.clone();
    MenuEvent::set_event_handler(Some(move |event| {
        let _ = menu_proxy.send_event(UserEvent::Menu(event));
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

fn tray_image(running: bool) -> TrayImage {
    TrayImage::from_rgba(icon::render(32, running), 32, 32).expect("icon size matches its buffer")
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
        assert_eq!(entry_label(&json!({ "description": "" })), "(без описания)");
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
}
