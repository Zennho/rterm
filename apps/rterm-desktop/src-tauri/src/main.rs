#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod commands;
mod state;

use state::AppState;

fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();

    let app_state = AppState::bootstrap();

    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .manage(app_state)
        .invoke_handler(tauri::generate_handler![
            commands::list_hosts,
            commands::save_host,
            commands::delete_host,
            commands::host_has_saved_password,
            commands::host_set_password,
            commands::host_clear_password,
            commands::get_settings,
            commands::save_settings,
            commands::connect_session,
            commands::respond_challenge,
            commands::disconnect_session,
            commands::open_split_pty,
            commands::close_split_pty,
            commands::terminal_write,
            commands::terminal_resize,
            commands::sftp_list_local,
            commands::sftp_list_local_roots,
            commands::sftp_list_remote,
            commands::sftp_mkdir,
            commands::sftp_create_file,
            commands::sftp_chmod,
            commands::sftp_rename,
            commands::sftp_remove,
            commands::sftp_preview_remote_file,
            commands::sftp_write_remote_file,
            commands::sftp_upload,
            commands::sftp_download,
            commands::sftp_upload_dir,
            commands::sftp_download_dir,
            commands::sftp_transfer_remote_to_remote,
            commands::sftp_transfer_remote_to_remote_dir,
            commands::sftp_upload_local_paths,
            commands::sftp_list_transfers,
            commands::sftp_cancel_transfer,
            commands::sftp_toggle_pause_transfer,
            commands::sftp_clear_finished,
            commands::monitor_get_history,
            commands::monitor_set_interval,
            commands::monitor_set_paused,
            commands::x11_probe_local,
            commands::x11_list_channels,
            commands::x11_close_channel,
            commands::tunnels_list,
            commands::tunnels_add,
            commands::tunnels_toggle,
            commands::tunnels_start_auto_for_session,
            commands::tunnels_remove,
            commands::vault_list_keys,
            commands::vault_generate_ed25519,
            commands::vault_list_agent_keys,
            commands::vault_list_known_hosts,
            commands::vault_remove_known_host,
            commands::serial_list_ports,
            commands::serial_list_profiles,
            commands::serial_save_profile,
            commands::serial_delete_profile,
            commands::serial_connect,
            commands::serial_disconnect,
            commands::serial_write,
            commands::serial_set_signals,
            commands::serial_send_break,
            commands::serial_set_baud_rate,
            commands::local_list_shells,
            commands::local_open,
            commands::local_close,
            commands::local_write,
            commands::local_resize,
            commands::get_runtime_env,
        ])
        .run(tauri::generate_context!())
        .expect("启动 rterm 桌面应用失败");
}
