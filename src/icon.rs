//! The Toggl Track mark (a power symbol on a disc), drawn in code so the tray, the window and
//! the .exe share one source. Also compiled into build.rs, which packs it into the .ico.

/// Renders the icon as straight-alpha RGBA, `size` x `size` pixels.
/// `active` is the brand pink used for the app itself and a running timer; otherwise the disc is grey.
pub fn render(size: u32, active: bool) -> Vec<u8> {
    const SS: u32 = 4; // supersampling per axis
    let (disc, glyph) = if active {
        ([0xE5, 0x7C, 0xD8], [0x2C, 0x13, 0x38])
    } else {
        ([0x8A, 0x8A, 0x8A], [0x1B, 0x1B, 0x1B])
    };

    let mut out = Vec::with_capacity((size * size * 4) as usize);
    for py in 0..size {
        for px in 0..size {
            let (mut inside, mut marked) = (0u32, 0u32);
            for sy in 0..SS {
                for sx in 0..SS {
                    let x = (px as f32 + (sx as f32 + 0.5) / SS as f32) / size as f32;
                    let y = (py as f32 + (sy as f32 + 0.5) / SS as f32) / size as f32;
                    if distance(x, y, 0.5, 0.5) <= 0.5 {
                        inside += 1;
                        if in_power_symbol(x, y) {
                            marked += 1;
                        }
                    }
                }
            }
            let mix = if inside == 0 { 0.0 } else { marked as f32 / inside as f32 };
            for c in 0..3 {
                out.push((disc[c] as f32 + (glyph[c] as f32 - disc[c] as f32) * mix).round() as u8);
            }
            out.push((inside as f32 / (SS * SS) as f32 * 255.0).round() as u8);
        }
    }
    out
}

/// The tray icon: a disc filling the icon with a number on it, the hours tracked today. The disc
/// is the brand pink while work goes on, grey when nothing is tracked and green once the day's goal
/// is met. `digits` is the number's coverage (0-255) on a square `scale` times finer than the icon,
/// as drawn by the system's font (win::text_mask); the icon is `size` x `size` pixels.
pub fn render_number(size: u32, working: bool, done: bool, digits: &[u8], scale: u32) -> Vec<u8> {
    const PINK: [f32; 3] = [229.0, 124.0, 216.0];
    const GREY: [f32; 3] = [150.0, 150.0, 150.0];
    const GREEN: [f32; 3] = [61.0, 214.0, 128.0];
    let disc = if done { GREEN } else if working { PINK } else { GREY };
    let ink = if working || done { [44.0, 19.0, 56.0] } else { [28.0, 28.0, 28.0] };
    let fine = size * scale;
    let mut out = Vec::with_capacity((size * size * 4) as usize);
    for py in 0..size {
        for px in 0..size {
            let (mut color, mut coverage) = ([0.0f32; 3], 0u32);
            for sy in 0..scale {
                for sx in 0..scale {
                    let (fx, fy) = (px * scale + sx, py * scale + sy);
                    let x = (fx as f32 + 0.5) / fine as f32;
                    let y = (fy as f32 + 0.5) / fine as f32;
                    if distance(x, y, 0.5, 0.5) > 0.5 {
                        continue;
                    }
                    let mark = digits.get((fy * fine + fx) as usize).copied().unwrap_or(0) as f32 / 255.0;
                    for c in 0..3 {
                        color[c] += disc[c] + (ink[c] - disc[c]) * mark;
                    }
                    coverage += 1;
                }
            }
            for c in color {
                out.push(if coverage > 0 { (c / coverage as f32).round() as u8 } else { 0 });
            }
            out.push((coverage as f32 / (scale * scale) as f32 * 255.0).round() as u8);
        }
    }
    out
}

fn distance(x: f32, y: f32, cx: f32, cy: f32) -> f32 {
    ((x - cx) * (x - cx) + (y - cy) * (y - cy)).sqrt()
}

/// A ring broken at the top, with a vertical bar through the break.
fn in_power_symbol(x: f32, y: f32) -> bool {
    const CENTER: (f32, f32) = (0.5, 0.505);
    let bar = (x - 0.5).abs() <= 0.031 && (0.185..=0.535).contains(&y);
    let from_center = distance(x, y, CENTER.0, CENTER.1);
    let ring = (0.19..=0.252).contains(&from_center);
    let gap = (x - 0.5).abs() <= 0.072 && y < CENTER.1;
    bar || (ring && !gap)
}
