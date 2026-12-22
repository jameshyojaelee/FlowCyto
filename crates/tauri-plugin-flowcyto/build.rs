const COMMANDS: &[&str] = &[
    "vault_get_root",
    "vault_set_root",
    "vault_read_workspace",
    "vault_write_workspace",
    "vault_list_fcs",
    "vault_read_fcs",
    "accel_parse_fcs_summary",
    "accel_bin_2d",
    "get_strict_offline_mode",
    "set_strict_offline_mode",
    "get_opened_files",
    "read_opened_file",
    "get_platform_info",
    "send_to_sigcurve",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS).build();
}
