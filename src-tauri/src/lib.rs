use openclaw::{actions, chat};
use tauri::Manager;

mod agent;
mod ai;
mod aichat;
mod alertpush;
mod alerts;
mod cmdindex;
mod code;
mod connectors;
mod db;
mod dbtunnel;
mod sftp;
mod diag;
mod editor;
mod embed;
mod events;
mod i18n;
mod ide;
mod k8s;
mod k8s_events;
mod kb;
mod keepass;
mod mikrotik;
mod net;
mod notes;
mod openclaw;
mod gopass;
mod passbolt;
mod popout;
mod ports;
mod process;
mod profile;
mod pty;
mod settings;
mod snippets;
mod ssh;
mod sysmon;
mod sysmon_session;
mod store;
mod tasks;
mod tools;
mod transfer;
mod updater;
mod winbox_import;
mod winshell;
mod yc;

/// The main window, from tauri.conf.json ("create": false there).
fn main_window(app: &tauri::App) -> tauri::Result<()> {
    let cfg = app.config().app.windows.iter().find(|w| w.label == "main").cloned().expect("main window in tauri.conf.json");
    #[allow(unused_mut)]
    let mut builder = tauri::WebviewWindowBuilder::from_config(app.handle(), &cfg)?;
    // e2e tests on Windows: msedgedriver enables DevTools through WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS,
    // which WebView2 150+ ignores in elevated processes (GitHub's Windows runners); passed through the
    // API it works. Debug builds only — release builds keep the runtime's hardening.
    #[cfg(all(windows, debug_assertions))]
    if let Ok(extra) = std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS") {
        builder = builder.additional_browser_args(&format!("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection {extra}"));
    }
    let builder = profile::isolate_window(builder).title(profile::app_title()).initialization_script(profile::init_script());
    builder.build()?;
    Ok(())
}

pub fn run() {
    // PATH сеанса рабочего стола беднее того, что в терминале: ярлык не читает ~/.bashrc
    #[cfg(unix)]
    process::fix_macos_path();
    // до сборки приложения: от окружения зависят папка настроек, имя журнала и данные вебвью
    profile::init();
    // ConPTY (kubectl/ssh/shell): hidden parent console so release builds do not flash conhost
    #[cfg(all(windows, not(debug_assertions)))]
    process::hide_console_for_conpty();

    tauri::Builder::default()
        .plugin(diag::log_plugin())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .manage(pty::PtyState::default())
        .manage(tools::ToolState::default())
        .manage(k8s::K8sState::default())
        .manage(keepass::KeepassState::default())
        .manage(dbtunnel::TunnelState::default())
        .manage(db::DbState::default())
        .manage(passbolt::PassboltState::default())
        .manage(ide::IdeState::default())
        .manage(alerts::AlertsState::default())
        .manage(sysmon::SysState::default())
        .manage(openclaw::OpenClawState::default())
        .manage(ai::AiState::default())
        .manage(k8s_events::EventsState::default())
        .manage(aichat::ChatState::default())
        .setup(|app| {
            diag::install_panic_hook();
            main_window(app)?;
            diag::start_watchdog(app.handle().clone());
            // окно выбора окружения: ни одно окружение ещё не открыто, его фоновые задачи не нужны
            if profile::is_picker() {
                log::info!("OpsDeck {} started: choosing an environment", app.package_info().version);
                return Ok(());
            }
            log::info!("OpsDeck {} started{}", app.package_info().version, profile::current().map(|p| format!(" (environment {p})")).unwrap_or_default());
            keepass::spawn_autolock(app.handle().clone());
            passbolt::spawn_autolock(app.handle().clone());
            tasks::spawn_reminders(app.handle().clone());
            ai::spawn_idle_stop(app.handle().clone());
            k8s_events::spawn(app.handle().clone());
            ide::start(app.handle().clone());
            embed::install(app.handle());
            popout::install(app.handle());
            alerts::load_data(&app.state::<alerts::AlertsState>());
            let handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                if let Err(e) = alerts::restart(&handle).await {
                    log::error!("alerts: {e}");
                    let _ = tauri::Emitter::emit(&handle, events::ALERTS_ERROR, e);
                }
            });
            Ok(())
        })
        .invoke_handler(diag::track(tauri::generate_handler![
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_ack,
            pty::pty_resize,
            pty::pty_kill,
            pty::pty_adopt,
            diag::log_ui,
            diag::logs_open,
            diag::logs_tail,
            diag::logs_path,
            diag::logs_info,
            pty::pty_record_start,
            pty::pty_record_stop,
            pty::pty_records_open,
            pty::shell_commands,
            editor::fs_list,
            editor::fs_git_status,
            editor::fs_git_stamp,
            editor::fs_resolve,
            editor::fs_reveal,
            editor::editors_detect,
            editor::editor_open,
            tools::tool_run,
            tools::tool_stop,
            connectors::connectors_list,
            connectors::connector_save,
            connectors::connector_delete,
            connectors::connector_open,
            connectors::connector_regen_token,
            embed::web_embed_show,
            embed::web_embed_hide,
            embed::web_embed_close,
            embed::web_embed_nav,
            embed::open_external,
            k8s::k8s_contexts,
            k8s::k8s_import,
            k8s::k8s_remove_source,
            k8s::k8s_shell_config,
            k8s::k8s_save_text,
            k8s::k8s_list,
            k8s::k8s_names,
            k8s::k8s_get_yaml,
            k8s::k8s_secret_data,
            k8s::k8s_apply_yaml,
            k8s::k8s_create_yaml,
            k8s::k8s_secret_set,
            k8s::k8s_delete,
            k8s::k8s_cleanup_pods,
            k8s::k8s_scale,
            k8s::k8s_restart,
            k8s::k8s_logs_start,
            k8s::k8s_logs_stop,
            k8s::k8s_logs_workload_start,
            k8s::k8s_prefs_get,
            k8s::k8s_prefs_set,
            k8s::k8s_delete_context,
            k8s::k8s_system_contexts,
            k8s::k8s_import_contexts,
            k8s::k8s_watch_start,
            k8s::k8s_watch_stop,
            k8s::k8s_metrics,
            k8s::k8s_helm_releases,
            k8s::k8s_helm_release,
            k8s::k8s_argo_action,
            k8s::k8s_external_secret_sync,
            k8s::k8s_crds,
            k8s::k8s_object_events,
            profile::profiles_list,
            profile::profile_create,
            profile::profile_update,
            profile::profile_start_set,
            profile::profile_open,
            profile::profile_pick,
            settings::settings_get,
            settings::settings_set,
            settings::settings_detect,
            keepass::kp_status,
            keepass::kp_unlock,
            keepass::kp_lock,
            keepass::kp_entries,
            keepass::kp_copy,
            keepass::kp_reveal,
            keepass::kp_notes,
            keepass::kp_open_external,
            keepass::clip_write,
            keepass::clip_read,
            gopass::gp_status,
            gopass::gp_entries,
            gopass::gp_copy,
            gopass::gp_username,
            gopass::gp_forget,
            passbolt::pb_status,
            passbolt::pb_import_kit,
            passbolt::pb_forget,
            passbolt::pb_unlock,
            passbolt::pb_mfa,
            passbolt::pb_lock,
            passbolt::pb_reload,
            passbolt::pb_entries,
            passbolt::pb_copy,
            passbolt::pb_reveal,
            passbolt::pb_notes,
            passbolt::pb_open_external,
            passbolt::pb_pick_file,
            code::code_read,
            code::code_write,
            code::code_create,
            code::code_search,
            code::code_rename,
            code::code_copy,
            code::code_delete,
            code::code_tf_fmt,
            code::code_git_log,
            code::code_git_stamp,
            code::code_git_diff,
            code::code_git_show,
            code::code_git_ci_files,
            code::code_git_tags,
            code::code_git_branches,
            code::code_git_op,
            code::pick_folder,
            i18n::set_lang,
            openclaw::openclaw_profiles,
            openclaw::openclaw_profile_save,
            openclaw::openclaw_open_dashboard,
            chat::openclaw_chat_send,
            chat::openclaw_chat_cancel,
            chat::openclaw_chat_history,
            chat::openclaw_chat_forget,
            actions::openclaw_action,
            openclaw::openclaw_profile_activate,
            openclaw::openclaw_profile_delete,
            openclaw::openclaw_gateway_start,
            openclaw::openclaw_gateway_stop,
            openclaw::openclaw_ai_sync,
            openclaw::openclaw_status,
            ai::ai_status,
            ai::ai_install,
            ai::ai_cancel,
            ai::ai_remove,
            ai::ai_models,
            ai::ai_select,
            ai::ai_remove_model,
            ai::ai_pick_model,
            ai::ai_set_gpu,
            ai::ai_set_ctx,
            ai::ai_command,
            ai::ai_test,
            winshell::win_shells,
            aichat::ai_chat,
            k8s_events::k8s_history,
            k8s_events::k8s_history_set,
            k8s_events::k8s_history_clear,
            transfer::transfer_parts,
            transfer::transfer_export,
            transfer::transfer_pick,
            transfer::transfer_inspect,
            transfer::transfer_import,
            transfer::app_restart,
            aichat::ai_chat_stop,
            aichat::ai_chat_history_load,
            aichat::ai_chat_history_save,
            aichat::ai_chat_history_clear,
            winshell::wt_settings,
            winbox_import::mt_import_scan,
            winbox_import::mt_import,
            winbox_import::mt_import_pick,
            settings::ai_key_clear,
            cmdindex::cmd_suggest,
            db::db_list,
            db::db_pick_ca,
            db::db_save,
            db::db_delete,
            db::db_test,
            db::db_query,
            db::db_tree,
            mikrotik::mt_list,
            mikrotik::mt_save,
            mikrotik::mt_delete,
            mikrotik::mt_winbox,
            mikrotik::mt_ssh,
            notes::notes_list,
            notes::note_read,
            notes::note_write,
            notes::note_move,
            notes::note_delete,
            notes::vaults_list,
            notes::vault_open,
            notes::vault_create,
            notes::vault_activate,
            notes::vault_forget,
            notes::vault_validate_path,
            notes::notes_tags,
            tasks::tasks_list,
            tasks::task_update,
            tasks::task_delete,
            tasks::task_format,
            tasks::task_add,
            tasks::task_describe,
            tasks::task_add_sub,
            tasks::task_snooze,
            notes::note_search,
            notes::note_open_obsidian,
            notes::note_daily,
            snippets::snippets_list,
            updater::update_check,
            updater::app_version,
            updater::update_install,
            updater::update_prepare,
            updater::update_notice,
            updater::releases_list,
            alerts::alerts_get,
            alerts::alerts_ack,
            alerts::alerts_clear,
            alerts::alerts_config_get,
            alerts::alerts_config_set,
            alerts::alerts_push_test,
            alerts::alerts_poll_now,
            alerts::alerts_resolve,
            alerts::alerts_mute,
            alerts::alerts_test_source,
            alerts::alerts_sources,
            ssh::ssh_list,
            ssh::ssh_address,
            ssh::ssh_keys,
            dbtunnel::web_share_tunnel,
            dbtunnel::web_share_close,
            dbtunnel::web_share_ready,
            kb::kb_info,
            kb::kb_open,
            yc::yc_status,
            yc::yc_set_path,
            yc::yc_use_profile,
            yc::yc_clouds,
            yc::yc_folders,
            yc::yc_instances,
            yc::yc_instance_op,
            yc::yc_networks,
            yc::yc_subnets,
            yc::yc_sec_groups,
            yc::yc_addresses,
            yc::yc_service_accounts,
            yc::yc_bindings,
            yc::yc_billing,
            agent::agent_policy,
            agent::agent_policy_save,
            agent::agent_check,
            agent::agent_exec,
            agent::agent_audit,
            agent::agent_brain,
            agent::agent_rules_file,
            popout::popout_views,
            popout::window_popout,
            popout::window_focus_main,
            popout::term_handoff_put,
            popout::term_handoff_take,
            sftp::sftp_list,
            sftp::sftp_get,
            sftp::sftp_put,
            sftp::sftp_mkdir,
            sftp::sftp_rename,
            sftp::sftp_delete,
            sftp::sftp_between,
            code::code_unpushed,
            ssh::ssh_key_perms,
            ssh::ssh_key_fix_perms,
            ssh::ssh_save,
            ssh::ssh_delete,
            ssh::ssh_note_set,
            ssh::ssh_connect,
            ssh::ssh_local_user,
            ssh::ssh_config_group,
            ssh::ssh_group_rename,
            sysmon::sys_local,
            sysmon::sys_remote,
            sysmon::mon_probe,
            ports::ports_scan,
            ports::ports_listening,
            snippets::snippets_save,
            ide::ide_selection,
            ide::ide_editor,
            ide::ide_at_mention,
            ide::ide_status,
        ]))
        .build(tauri::generate_context!())
        .expect("error while building OpsDeck")
        .run(|app, event| {
            if let tauri::RunEvent::Exit = event {
                k8s_events::flush(app);
                dbtunnel::close_all(&app.state::<dbtunnel::TunnelState>());
                log::info!("OpsDeck exiting");
                ide::cleanup(app);
                openclaw::shutdown(app);
                ai::shutdown(app);
                #[cfg(target_os = "linux")]
                embed::release_layer();
                updater::install_pending();
            }
        });
}


#[cfg(test)]
mod tests {
    /// A synchronous tauri command runs on the UI thread (diag.rs logs it as "slow command on UI
    /// thread"): keyring, disk and process work must stay in `async` commands so the window keeps
    /// painting. Checking the signature at compile time costs nothing and fails if one of them is
    /// turned back into `sync`. A function item is only mentioned, never called.
    #[test]
    fn io_commands_stay_off_the_ui_thread() {
        macro_rules! assert_async {
            ($f:path $(, $arg:ty)*) => {{
                fn is_async<Fut: std::future::Future>(_: impl FnOnce($($arg),*) -> Fut) {}
                is_async($f);
            }};
        }
        use tauri::AppHandle;
        assert_async!(crate::settings::settings_set, crate::settings::Settings);
        assert_async!(crate::connectors::connectors_list);
        assert_async!(crate::connectors::connector_save, crate::connectors::Connector, Option<String>, Option<String>);
        assert_async!(crate::db::db_list);
        assert_async!(crate::db::db_save, tauri::State<'static, crate::db::DbState>, crate::db::DbProfile, Option<String>);
        assert_async!(crate::openclaw::chat::openclaw_chat_send, AppHandle, String, String, String, String);
        assert_async!(crate::openclaw::chat::openclaw_chat_cancel, AppHandle, String, String);
        assert_async!(crate::openclaw::chat::openclaw_chat_history, AppHandle, String);
        assert_async!(crate::openclaw::chat::openclaw_chat_forget, AppHandle, String, String);
        assert_async!(crate::openclaw::openclaw_profiles);
        assert_async!(crate::openclaw::openclaw_profile_save, AppHandle, crate::openclaw::OpenClawProfile, Option<String>);
        assert_async!(crate::openclaw::openclaw_open_dashboard, String);
        assert_async!(crate::openclaw::actions::openclaw_action, AppHandle, String, String, crate::openclaw::actions::Options);
        assert_async!(crate::openclaw::openclaw_profile_activate, AppHandle, String);
        assert_async!(crate::openclaw::openclaw_profile_delete, AppHandle, String);
        assert_async!(crate::openclaw::openclaw_gateway_start, AppHandle, String);
        assert_async!(crate::openclaw::openclaw_gateway_stop, AppHandle, String);
        assert_async!(crate::openclaw::openclaw_ai_sync, AppHandle, String);
        assert_async!(crate::openclaw::openclaw_status, AppHandle, String);
        assert_async!(crate::ai::ai_remove, AppHandle);
        assert_async!(crate::ai::ai_remove_model, AppHandle, String);
        assert_async!(crate::ai::ai_set_ctx, AppHandle, u32);
        assert_async!(crate::k8s::k8s_contexts);
        assert_async!(crate::k8s::k8s_import, Option<String>, Option<String>, Option<String>);
        assert_async!(crate::k8s::k8s_prefs_set, crate::k8s::K8sPrefs);
        assert_async!(crate::ssh::ssh_keys);
        assert_async!(crate::ssh::ssh_key_perms, String);
        assert_async!(crate::ssh::ssh_key_fix_perms, String);
        assert_async!(crate::ssh::ssh_save, crate::ssh::SshHost, Option<String>);
        assert_async!(crate::agent::agent_policy_save, crate::agent::Policy);
        assert_async!(crate::agent::agent_audit, usize);
        assert_async!(crate::pty::pty_record_start, AppHandle, String, String);
        assert_async!(crate::pty::pty_record_stop, AppHandle, String);
        assert_async!(crate::editor::editor_open, String, String, Option<u32>, Option<String>);
        assert_async!(crate::notes::vault_open, String, Option<String>);
        assert_async!(crate::notes::vault_create, String, String);
        assert_async!(crate::notes::vault_activate, String);
        assert_async!(crate::notes::vault_forget, String);
    }
}
