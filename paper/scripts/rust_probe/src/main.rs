#[allow(dead_code)]
#[path = "/scratch/jameslee/projects/FlowCyto/crates/tauri-plugin-flowcyto/src/vault.rs"]
mod vault;

#[allow(dead_code)]
#[path = "/scratch/jameslee/projects/FlowCyto/crates/tauri-plugin-flowcyto/src/accel.rs"]
mod accel;

use std::path::Path;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 2 {
        eprintln!("usage: rust_probe <fcs_path> [--dump-bin <out_f32_le_path>]");
        std::process::exit(2);
    }
    let res = accel::parse_fcs31_file_bounded(Path::new(&args[1]), 512 * 1024 * 1024);
    match res {
        Ok(parsed) => {
            if args.len() >= 4 && args[2] == "--dump-bin" {
                use std::io::Write;
                let mut f = std::fs::File::create(&args[3]).expect("create dump");
                for col in &parsed.columns {
                    for &v in col {
                        f.write_all(&v.to_le_bytes()).expect("write");
                    }
                }
            }
            let summary = accel::summarize_fcs31(&parsed);
            let out = serde_json::json!({
                "ok": true,
                "version": parsed.version,
                "event_count": parsed.event_count,
                "channel_count": parsed.channels.len(),
                "little_endian": parsed.little_endian,
                "sample_channels": parsed.channels.iter().enumerate().filter(|(i, _)| *i >= 416).map(|(i, c)| {
                    let first5: Vec<serde_json::Value> = parsed.columns[i].iter().take(5).map(|&v| {
                        if v.is_finite() { serde_json::json!(v) } else { serde_json::json!(format!("{v}")) }
                    }).collect();
                    let non_finite = parsed.columns[i].iter().filter(|v| !v.is_finite()).count();
                    let subnormal = parsed.columns[i].iter().filter(|v| v.is_subnormal()).count();
                    let s = &summary.channels[i];
                    serde_json::json!({
                        "index_1based": i + 1,
                        "name": c.name,
                        "first5_f32": first5,
                        "non_finite_count": non_finite,
                        "subnormal_count": subnormal,
                        "summary_min": s.min,
                        "summary_max": s.max,
                        "summary_mean": s.mean,
                        "finite_count": s.finite_count,
                    })
                }).collect::<Vec<_>>(),
            });
            println!("{}", serde_json::to_string_pretty(&out).unwrap());
        }
        Err(e) => {
            println!("{}", serde_json::json!({"ok": false, "error": e.to_string()}));
        }
    }
}
