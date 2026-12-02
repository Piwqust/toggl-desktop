//! Thin wrappers over the Win32 calls the app needs.

use std::{env, ffi::c_void, mem, ptr};

use windows_sys::core::{GUID, HRESULT};
use windows_sys::Win32::{
    Foundation::{GetLastError, ERROR_ALREADY_EXISTS, ERROR_SUCCESS, HWND, RECT, SYSTEMTIME},
    Graphics::{
        Dwm::{DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND},
        Gdi::{
            CreateCompatibleDC, CreateDIBSection, CreateFontW, DeleteDC, DeleteObject, DrawTextW, GdiFlush, SelectObject,
            SetBkMode, SetTextColor, ANTIALIASED_QUALITY, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CLIP_DEFAULT_PRECIS,
            DEFAULT_CHARSET, DEFAULT_PITCH, DIB_RGB_COLORS, DT_CENTER, DT_NOPREFIX, DT_SINGLELINE, DT_VCENTER, FW_BOLD,
            OUT_DEFAULT_PRECIS, TRANSPARENT,
        },
    },
    System::{
        Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED},
        Registry::{
            RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ,
            RRF_RT_REG_SZ,
        },
        SystemInformation::{GetLocalTime, GetTickCount},
        Threading::{CreateEventW, SetEvent, WaitForSingleObject, INFINITE},
    },
    UI::{
        Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO},
        HiDpi::{GetDpiForSystem, GetSystemMetricsForDpi},
        Shell::{
            SHQueryUserNotificationState, ShellExecuteW, TaskbarList, QUNS_BUSY, QUNS_NOT_PRESENT, QUNS_PRESENTATION_MODE,
            QUNS_RUNNING_D3D_FULL_SCREEN, TBPF_NOPROGRESS, TBPF_NORMAL, TBPF_PAUSED,
        },
        WindowsAndMessaging::{
            GetForegroundWindow, MessageBoxW, SM_CXSMICON, ShowWindow, MB_ICONERROR, MB_OK, SW_HIDE, SW_SHOW, SW_SHOWNOACTIVATE,
            SW_SHOWNORMAL,
        },
    },
};

const RUN_KEY: &str = "Software\\Microsoft\\Windows\\CurrentVersion\\Run";

/// NUL-terminated UTF-16 for Win32 calls.
fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(Some(0)).collect()
}

pub fn message_box(text: &str) {
    let (text, caption) = (wide(text), wide("Toggl Desktop"));
    unsafe {
        MessageBoxW(ptr::null_mut(), text.as_ptr(), caption.as_ptr(), MB_OK | MB_ICONERROR);
    }
}

/// Opens a web link in the default browser. Anything that is not http(s) is ignored,
/// so a page cannot make the shell run a local file.
pub fn open_in_browser(url: &str) {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return;
    }
    let (verb, target) = (wide("open"), wide(url));
    unsafe {
        ShellExecuteW(ptr::null_mut(), verb.as_ptr(), target.as_ptr(), ptr::null(), ptr::null(), SW_SHOWNORMAL);
    }
}

pub fn autostart_enabled(value_name: &str) -> bool {
    let (key, value) = (wide(RUN_KEY), wide(value_name));
    let status = unsafe {
        RegGetValueW(
            HKEY_CURRENT_USER,
            key.as_ptr(),
            value.as_ptr(),
            RRF_RT_REG_SZ,
            ptr::null_mut(),
            ptr::null_mut(),
            ptr::null_mut(),
        )
    };
    status == ERROR_SUCCESS
}

/// Adds or removes the "run at sign-in" entry; `arguments` are appended to this executable's path.
pub fn set_autostart(value_name: &str, enabled: bool, arguments: &str) {
    let (key, value) = (wide(RUN_KEY), wide(value_name));
    unsafe {
        if enabled {
            let Ok(exe) = env::current_exe() else { return };
            let command = wide(&format!("\"{}\" {arguments}", exe.display()));
            let bytes = (command.len() * 2) as u32;
            RegSetKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), value.as_ptr(), REG_SZ, command.as_ptr().cast(), bytes);
        } else {
            RegDeleteKeyValueW(HKEY_CURRENT_USER, key.as_ptr(), value.as_ptr());
        }
    }
}

/// A named event that marks this copy as the running one and lets later launches wake it.
pub struct InstanceSignal(usize);

impl InstanceSignal {
    /// Returns `None` when another copy already holds `name`
    /// (after asking that copy to show its window, if `wake_other`).
    pub fn claim(name: &str, wake_other: bool) -> Option<Self> {
        let name = wide(name);
        unsafe {
            let event = CreateEventW(ptr::null(), 0, 0, name.as_ptr());
            if event.is_null() {
                return Some(Self(0)); // cannot tell: run anyway, without the wake-up signal
            }
            if GetLastError() == ERROR_ALREADY_EXISTS {
                if wake_other {
                    SetEvent(event);
                }
                return None;
            }
            Some(Self(event as usize))
        }
    }

    /// Blocks until another launch signals. Returns false when there is nothing to wait on.
    pub fn wait(&self) -> bool {
        if self.0 == 0 {
            return false;
        }
        unsafe { WaitForSingleObject(self.0 as _, INFINITE) };
        true
    }
}

/// The side of a small icon (the tray's) at the system's display scale: 16 px at 100%, 20 at 125%...
pub fn small_icon_size() -> u32 {
    let size = unsafe { GetSystemMetricsForDpi(SM_CXSMICON, GetDpiForSystem()) };
    if (12..=64).contains(&size) { size as u32 } else { 16 }
}

/// `text` in Segoe UI Bold as coverage (0-255, one byte per pixel) on a `side` x `side` square, the
/// ink centred on it. `em` is the font's height as a share of `side`. Drawn large and grey-scale
/// smoothed, for the caller to shrink into an icon.
pub fn text_mask(text: &str, side: u32, em: f32) -> Vec<u8> {
    let count = (side * side) as usize;
    let mut raw = vec![0u8; count];
    unsafe {
        let dc = CreateCompatibleDC(ptr::null_mut());
        if dc.is_null() {
            return raw;
        }
        let mut info: BITMAPINFO = mem::zeroed();
        info.bmiHeader.biSize = mem::size_of::<BITMAPINFOHEADER>() as u32;
        info.bmiHeader.biWidth = side as i32;
        info.bmiHeader.biHeight = -(side as i32); // top-down rows
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB;
        let mut bits: *mut c_void = ptr::null_mut();
        let bitmap = CreateDIBSection(dc, &info, DIB_RGB_COLORS, &mut bits, ptr::null_mut(), 0);
        if bitmap.is_null() || bits.is_null() {
            DeleteDC(dc);
            return raw;
        }
        let old_bitmap = SelectObject(dc, bitmap);
        let face = wide("Segoe UI");
        let font = CreateFontW(
            -((side as f32 * em).round() as i32),
            0,
            0,
            0,
            FW_BOLD as i32,
            0,
            0,
            0,
            DEFAULT_CHARSET as u32,
            OUT_DEFAULT_PRECIS as u32,
            CLIP_DEFAULT_PRECIS as u32,
            ANTIALIASED_QUALITY as u32,
            DEFAULT_PITCH as u32,
            face.as_ptr(),
        );
        let old_font = SelectObject(dc, font);
        SetTextColor(dc, 0x00FF_FFFF);
        SetBkMode(dc, TRANSPARENT as i32);
        let mut rect = RECT { left: 0, top: 0, right: side as i32, bottom: side as i32 };
        let text = wide(text);
        DrawTextW(dc, text.as_ptr(), (text.len() - 1) as i32, &mut rect, DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX);
        GdiFlush();
        let pixels = std::slice::from_raw_parts(bits as *const u8, count * 4);
        for (cover, pixel) in raw.iter_mut().zip(pixels.as_chunks::<4>().0) {
            *cover = pixel[0].max(pixel[1]).max(pixel[2]);
        }
        SelectObject(dc, old_font);
        DeleteObject(font);
        SelectObject(dc, old_bitmap);
        DeleteObject(bitmap);
        DeleteDC(dc);
    }
    // The font's line box is not its ink: move the ink itself to the middle.
    let side = side as i32;
    let (mut left, mut top, mut right, mut bottom) = (side, side, -1, -1);
    for (index, &cover) in raw.iter().enumerate() {
        if cover > 24 {
            let (x, y) = (index as i32 % side, index as i32 / side);
            (left, top, right, bottom) = (left.min(x), top.min(y), right.max(x), bottom.max(y));
        }
    }
    if right < 0 {
        return raw;
    }
    let (dx, dy) = ((side - 1 - right - left) / 2, (side - 1 - bottom - top) / 2);
    let mut centred = vec![0u8; count];
    for y in 0..side {
        for x in 0..side {
            let (from_x, from_y) = (x - dx, y - dy);
            if (0..side).contains(&from_x) && (0..side).contains(&from_y) {
                centred[(y * side + x) as usize] = raw[(from_y * side + from_x) as usize];
            }
        }
    }
    centred
}

/// Seconds since the last keyboard or mouse input in this session.
pub fn idle_seconds() -> u64 {
    let mut info = LASTINPUTINFO { cbSize: mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
    unsafe {
        if GetLastInputInfo(&mut info) == 0 {
            return 0;
        }
        (GetTickCount().wrapping_sub(info.dwTime) / 1000) as u64
    }
}

/// The local date and time of day.
pub fn local_time() -> SYSTEMTIME {
    let mut time: SYSTEMTIME = unsafe { mem::zeroed() };
    unsafe { GetLocalTime(&mut time) };
    time
}

/// Whether a window that pops up now would land in the middle of something: a game, a video or a
/// presentation filling the screen, or a screen that is locked.
pub fn screen_use() -> ScreenUse {
    let mut state = 0;
    if unsafe { SHQueryUserNotificationState(&mut state) } < 0 {
        return ScreenUse::Free;
    }
    match state {
        QUNS_BUSY | QUNS_RUNNING_D3D_FULL_SCREEN | QUNS_PRESENTATION_MODE => ScreenUse::FullScreen,
        QUNS_NOT_PRESENT => ScreenUse::Locked,
        _ => ScreenUse::Free,
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum ScreenUse {
    Free,
    FullScreen,
    Locked,
}

/// Asks Windows 11 to round the corners of a borderless window (no effect on Windows 10).
pub fn round_corners(hwnd: isize) {
    let preference = DWMWCP_ROUND;
    unsafe {
        DwmSetWindowAttribute(
            hwnd as _,
            DWMWA_WINDOW_CORNER_PREFERENCE as u32,
            ptr::from_ref(&preference).cast(),
            mem::size_of_val(&preference) as u32,
        );
    }
}

/// Shows a window, either taking the keyboard focus or leaving it where it is.
pub fn show(hwnd: isize, activate: bool) {
    unsafe { ShowWindow(hwnd as _, if activate { SW_SHOW } else { SW_SHOWNOACTIVATE }) };
}

/// True when this top-level window is the one the user is working in.
pub fn is_foreground(hwnd: isize) -> bool {
    unsafe { GetForegroundWindow() as isize == hwnd }
}

pub fn hide(hwnd: isize) {
    unsafe { ShowWindow(hwnd as _, SW_HIDE) };
}

/// How the progress on a window's taskbar button looks: Windows draws normal progress green and
/// paused progress yellow.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum TaskbarProgress {
    None,
    Normal,
    Paused,
}

/// The taskbar's ITaskbarList3, for progress drawn on a window's taskbar button. windows-sys has
/// no COM interfaces, so its methods are called through the vtable by their slot numbers.
pub struct Taskbar(*mut c_void);

// ITaskbarList3 (IID ea1afb91-9e28-4b86-90e9-9e9f8a5eefaf): IUnknown 0-2, ITaskbarList 3-7
// (HrInit = 3), ITaskbarList2 8, then SetProgressValue = 9 and SetProgressState = 10.
const IID_TASKBAR_LIST3: GUID = GUID::from_u128(0xea1afb91_9e28_4b86_90e9_9e9f8a5eefaf);
const SLOT_HR_INIT: usize = 3;
const SLOT_SET_PROGRESS_VALUE: usize = 9;
const SLOT_SET_PROGRESS_STATE: usize = 10;
const SLOT_RELEASE: usize = 2;

impl Taskbar {
    /// None when the taskbar is not available (no shell running, for example).
    pub fn new() -> Option<Self> {
        unsafe {
            // Already done by the windowing code on this thread; harmless when it was.
            CoInitializeEx(ptr::null(), COINIT_APARTMENTTHREADED as u32);
            let mut object: *mut c_void = ptr::null_mut();
            let created = CoCreateInstance(&TaskbarList, ptr::null_mut(), CLSCTX_INPROC_SERVER, &IID_TASKBAR_LIST3, &mut object);
            if created < 0 || object.is_null() {
                return None;
            }
            let taskbar = Self(object);
            let init: unsafe extern "system" fn(*mut c_void) -> HRESULT = mem::transmute(taskbar.slot(SLOT_HR_INIT));
            (init(object) >= 0).then_some(taskbar)
        }
    }

    unsafe fn slot(&self, index: usize) -> usize {
        let vtable = *(self.0 as *const *const usize);
        *vtable.add(index)
    }

    /// Draws `share` (0..=1) on the window's taskbar button, or clears it.
    pub fn set(&self, hwnd: isize, state: TaskbarProgress, share: f64) {
        unsafe {
            let set_state: unsafe extern "system" fn(*mut c_void, HWND, i32) -> HRESULT = mem::transmute(self.slot(SLOT_SET_PROGRESS_STATE));
            let flags = match state {
                TaskbarProgress::None => TBPF_NOPROGRESS,
                TaskbarProgress::Normal => TBPF_NORMAL,
                TaskbarProgress::Paused => TBPF_PAUSED,
            };
            set_state(self.0, hwnd as HWND, flags);
            if state != TaskbarProgress::None {
                let set_value: unsafe extern "system" fn(*mut c_void, HWND, u64, u64) -> HRESULT =
                    mem::transmute(self.slot(SLOT_SET_PROGRESS_VALUE));
                set_value(self.0, hwnd as HWND, (share.clamp(0.0, 1.0) * 1000.0).round() as u64, 1000);
            }
        }
    }
}

impl Drop for Taskbar {
    fn drop(&mut self) {
        unsafe {
            let release: unsafe extern "system" fn(*mut c_void) -> u32 = mem::transmute(self.slot(SLOT_RELEASE));
            release(self.0);
        }
    }
}
