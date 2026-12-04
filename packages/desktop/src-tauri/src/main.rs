// Prevents additional console window on Windows in release
#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

#[cfg(feature = "standalone")]
mod standalone;

fn main() {
    // Initialize logging
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("info")).init();

    #[cfg(feature = "standalone")]
    standalone::run();
    #[cfg(not(feature = "standalone"))]
    hackerai_desktop_lib::run();
}
