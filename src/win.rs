//! Thin wrappers over the Win32 calls the app needs.

use std::{env, mem, ptr};

use windows_sys::Win32::{
    Foundation::{GetLastError, ERROR_ALREADY_EXISTS, ERROR_SUCCESS},
    Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND},
    System::{
        Registry::{
            RegDeleteKeyValueW, RegGetValueW, RegSetKeyValueW, HKEY_CURRENT_USER, REG_SZ,
            RRF_RT_REG_SZ,
        },
        SystemInformation::GetTickCount,
        Threading::{CreateEventW, SetEvent, WaitForSingleObject, INFINITE},
    },
    UI::{
        Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO},
        Shell::ShellExecuteW,
        WindowsAndMessaging::{
            GetForegroundWindow, MessageBoxW, ShowWindow, MB_ICONERROR, MB_OK, SW_HIDE, SW_SHOW, SW_SHOWNOACTIVATE,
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
