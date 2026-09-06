// aom-mx-tauri — Tauri v2 实现的矩阵 fixture。界面是 ../mxpage.html（构建脚本拷成
// dist/index.html 并追加一段把 MX_PROVOKE 接到 Rust 侧的胶水）。
// 以 Accessory 启动、窗口 focus:false，所以起来时不抢前台；抢前台只发生在
// "MX Provoke" 打开之后，那正是要考验前台守卫的那件事。
use tauri::Manager;

#[tauri::command]
fn mx_provoke(app: tauri::AppHandle) {
    // Tauri 的等价物：把窗口要到前台。
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.set_focus();
    }
}

#[tauri::command]
fn mx_popup(app: tauri::AppHandle, seq: u32) {
    let label = format!("mxpopup{}", seq);
    if let Ok(w) = tauri::WebviewWindowBuilder::new(
        &app,
        label.clone(),
        tauri::WebviewUrl::App("index.html".into()),
    )
    .title(format!("MX Popup Window {}", seq))
    .inner_size(240.0, 120.0)
    .build()
    {
        let app2 = app.clone();
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(2));
            if let Some(x) = app2.get_webview_window(&label) {
                let _ = x.close();
            }
            let _ = w;
        });
    }
}

fn main() {
    tauri::Builder::default()
        .setup(|app| {
            // 默认 Accessory（不进 Dock、不进 Cmd-Tab）。AOM_MX_TAURI_REGULAR=1 时改成
            // Regular——用来分清「AX 看不见 Tauri 的窗口」是 Tauri 的性质，还是
            // accessory 策略带来的。
            #[cfg(target_os = "macos")]
            if std::env::var("AOM_MX_TAURI_REGULAR").as_deref() != Ok("1") {
                app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![mx_provoke, mx_popup])
        .run(tauri::generate_context!())
        .expect("aom-mx-tauri failed to run");
}
