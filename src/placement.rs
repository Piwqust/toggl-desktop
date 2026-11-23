//! Where the windows were left, saved as one line of numbers per file.

use std::{fs, path::Path};

use tao::{monitor::MonitorHandle, window::Window};

/// Position and size of the main window.
#[derive(Clone, Copy)]
pub struct WindowState {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
    pub maximized: bool,
}

impl WindowState {
    pub fn load(path: &Path) -> Option<Self> {
        let n = read_numbers(path)?;
        let state = Self {
            x: *n.first()? as i32,
            y: *n.get(1)? as i32,
            w: *n.get(2)? as u32,
            h: *n.get(3)? as u32,
            maximized: *n.get(4)? == 1,
        };
        (state.w >= 200 && state.h >= 200).then_some(state)
    }

    pub fn save(&self, path: &Path) {
        let text = format!("{} {} {} {} {}", self.x, self.y, self.w, self.h, self.maximized as u8);
        let _ = fs::write(path, text);
    }

    /// Reads the window's placement. A hidden or minimized window keeps the previous one,
    /// and a maximized window keeps the previous size to restore to.
    pub fn capture(window: &Window, previous: Option<Self>) -> Option<Self> {
        if !window.is_visible() || window.is_minimized() {
            return previous;
        }
        let size = window.inner_size();
        let position = window.outer_position().ok()?;
        let current = Self { x: position.x, y: position.y, w: size.width, h: size.height, maximized: false };
        if window.is_maximized() {
            return Some(Self { maximized: true, ..previous.unwrap_or(current) });
        }
        Some(current)
    }

    pub fn is_on_screen(&self, monitors: &[MonitorHandle]) -> bool {
        is_reachable(self.x, self.y, self.w, monitors)
    }
}

/// Position of the mini timer and whether the user keeps it on screen.
#[derive(Clone, Copy)]
pub struct MiniState {
    pub position: Option<(i32, i32)>,
    pub visible: bool,
}

impl MiniState {
    pub fn load(path: &Path) -> Self {
        match read_numbers(path).as_deref() {
            Some([x, y, visible]) => Self { position: Some((*x as i32, *y as i32)), visible: *visible == 1 },
            Some([visible]) => Self { position: None, visible: *visible == 1 },
            _ => Self { position: None, visible: true },
        }
    }

    pub fn save(&self, path: &Path) {
        let text = match self.position {
            Some((x, y)) => format!("{x} {y} {}", self.visible as u8),
            None => format!("{}", self.visible as u8),
        };
        let _ = fs::write(path, text);
    }
}

/// True when enough of a window's top edge lies on some monitor to grab it with the mouse.
pub fn is_reachable(x: i32, y: i32, width: u32, monitors: &[MonitorHandle]) -> bool {
    monitors.iter().any(|monitor| {
        let origin = monitor.position();
        let size = monitor.size();
        let right = origin.x + size.width as i32;
        let bottom = origin.y + size.height as i32;
        x + width as i32 > origin.x + 100 && x < right - 100 && y > origin.y - 20 && y < bottom - 60
    })
}

fn read_numbers(path: &Path) -> Option<Vec<i64>> {
    fs::read_to_string(path).ok()?.split_whitespace().map(|part| part.parse().ok()).collect()
}
