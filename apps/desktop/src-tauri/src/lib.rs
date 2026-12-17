use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use std::process::{Child, Command};
use std::sync::Arc;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    Manager, State,
};

#[derive(Default)]
struct DesktopState {
    vfs_process: Mutex<Option<Child>>,
    mount_point: Mutex<String>,
    api_url: Mutex<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct DriveStatus {
    mounted: bool,
    mount_point: String,
    api_url: String,
    pid: Option<u32>,
}

#[tauri::command]
fn get_drive_status(state: State<'_, Arc<DesktopState>>) -> DriveStatus {
    let mut guard = state.vfs_process.lock();
    let pid = match guard.as_mut() {
        Some(child) => match child.try_wait() {
            Ok(None) => Some(child.id()),
            _ => {
                *guard = None;
                None
            }
        },
        None => None,
    };
    DriveStatus {
        mounted: pid.is_some(),
        mount_point: state.mount_point.lock().clone(),
        api_url: state.api_url.lock().clone(),
        pid,
    }
}

#[tauri::command]
fn mount_drive(
    state: State<'_, Arc<DesktopState>>,
    api_url: String,
    mount_point: String,
    token: String,
) -> Result<DriveStatus, String> {
    let mut guard = state.vfs_process.lock();
    if guard.is_some() {
        return Err("Virtual drive is already mounted".into());
    }
    let child = Command::new("clouddisk-vfs")
        .args([
            "--api-url",
            &api_url,
            "--mount",
            &mount_point,
            "--token",
            &token,
        ])
        .spawn()
        .map_err(|e| format!("Failed to start clouddisk-vfs: {e}"))?;
    let pid = child.id();
    *guard = Some(child);
    *state.mount_point.lock() = mount_point.clone();
    *state.api_url.lock() = api_url.clone();
    Ok(DriveStatus {
        mounted: true,
        mount_point,
        api_url,
        pid: Some(pid),
    })
}

#[tauri::command]
fn unmount_drive(state: State<'_, Arc<DesktopState>>) -> Result<(), String> {
    if let Some(mut child) = state.vfs_process.lock().take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    Ok(())
}

#[tauri::command]
fn save_credential(account: String, token: String) -> Result<(), String> {
    let entry = keyring::Entry::new("CloudDisk", &account).map_err(|e| e.to_string())?;
    entry.set_password(&token).map_err(|e| e.to_string())
}

#[tauri::command]
fn load_credential(account: String) -> Result<Option<String>, String> {
    let entry = keyring::Entry::new("CloudDisk", &account).map_err(|e| e.to_string())?;
    match entry.get_password() {
        Ok(pw) => Ok(Some(pw)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let shared_state = Arc::new(DesktopState {
        vfs_process: Mutex::new(None),
        mount_point: Mutex::new("Z:".to_string()),
        api_url: Mutex::new("http://127.0.0.1:3001/v1".to_string()),
    });

    tauri::Builder::default()
        .manage(shared_state)
        .setup(|app| {
            let show_item = MenuItem::with_id(app, "show", "Open CloudDisk", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &quit_item])?;

            let _tray = TrayIconBuilder::new()
                .menu(&menu)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "show" => {
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.show();
                            let _ = win.set_focus();
                        }
                    }
                    "quit" => {
                        let st = app.state::<Arc<DesktopState>>();
                        if let Some(mut c) = st.vfs_process.lock().take() {
                            let _ = c.kill();
                        }
                        app.exit(0);
                    }
                    _ => {}
                })
                .build(app)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_drive_status,
            mount_drive,
            unmount_drive,
            save_credential,
            load_credential
        ])
        .run(tauri::generate_context!())
        .expect("error while running CloudDisk desktop shell");
}
