/// Desktop shell entry point.
///
/// The window is configured in `tauri.conf.json` to load the canonical HTTPS
/// origin rather than a bundled copy, so the session cookie, CSRF token,
/// WebAuthn and camera secure-context rules are the same as in the browser.
/// The remote page gets no IPC bridge: the capability set stays on the local
/// webview, which is what keeps a compromised remote document from reaching
/// native commands.
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .run(tauri::generate_context!())
        .expect("error while running Mallchain");
}
