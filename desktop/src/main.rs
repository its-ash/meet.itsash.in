#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app;
mod call;
mod icons;
mod media;
mod net;
mod perm;

use eframe::{egui, egui_wgpu, wgpu};

fn main() -> eframe::Result {
    let _ = rustls::crypto::ring::default_provider().install_default();
    let mut vp = egui::ViewportBuilder::default()
        .with_title("Meet")
        .with_inner_size([1100.0, 720.0])
        .with_min_inner_size([420.0, 520.0]);
    if let Ok(icon) = eframe::icon_data::from_png_bytes(include_bytes!("../icons/icon.png")) {
        vp = vp.with_icon(icon);
    }
    let mut wgpu_options = eframe::WgpuConfiguration::default();
    if let egui_wgpu::WgpuSetup::CreateNew(setup) = &mut wgpu_options.wgpu_setup {
        setup.instance_descriptor.backends = wgpu::Backends::from_env().unwrap_or(wgpu::Backends::PRIMARY);
    }
    let opts = eframe::NativeOptions { viewport: vp, wgpu_options, ..Default::default() };
    let res = eframe::run_native("Meet", opts, Box::new(|cc| Ok(Box::new(app::App::new(cc)))));
    #[cfg(windows)]
    if let Err(e) = &res {
        show_error(&format!("Meet could not start:\n\n{e}"));
    }
    res
}

#[cfg(windows)]
fn show_error(msg: &str) {
    use std::iter::once;
    #[link(name = "user32")]
    unsafe extern "system" {
        fn MessageBoxW(hwnd: *mut core::ffi::c_void, text: *const u16, caption: *const u16, kind: u32) -> i32;
    }
    let text: Vec<u16> = msg.encode_utf16().chain(once(0)).collect();
    let title: Vec<u16> = "Meet".encode_utf16().chain(once(0)).collect();
    // SAFETY: Both pointers reference NUL-terminated UTF-16 buffers live across the call.
    unsafe {
        MessageBoxW(core::ptr::null_mut(), text.as_ptr(), title.as_ptr(), 0x10);
    }
}
