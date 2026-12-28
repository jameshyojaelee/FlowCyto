use crate::vault::{
    decode_fcs_channel_value, is_supported_fcs_version, parse_fcs_byte_order,
    parse_fcs_text_keywords, parse_header_offset_u64, read_bounded_regular_file,
    resolve_fcs_data_bounds_with_stride, resolve_stext_bounds, validate_fcs_binary_channels,
    FcsStreamReader, VaultError, MAX_FCS_PAR, MAX_FCS_TEXT_BYTES,
};
use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;
use thiserror::Error;

pub const MAX_FCS_FILE_BYTES_IPHONE: u64 = 128 * 1024 * 1024;
pub const MAX_FCS_FILE_BYTES_IPAD: u64 = 256 * 1024 * 1024;
pub const MAX_FCS_FILE_BYTES: u64 = MAX_FCS_FILE_BYTES_IPHONE;
pub const MAX_BIN_2D_SIZE: usize = 1024;

impl From<VaultError> for AccelError {
    fn from(err: VaultError) -> Self {
        match err {
            VaultError::Io(e) => AccelError::Io(e),
            other => AccelError::InvalidFcs(other.to_string()),
        }
    }
}

#[derive(Debug, Error)]
pub enum AccelError {
    #[error("I/O error: {0}")]
    Io(#[from] std::io::Error),
    #[error("invalid FCS 3.1 binary format: {0}")]
    InvalidFcs(String),
    #[error("invalid binning parameters: {0}")]
    InvalidBinParams(String),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelInfo {
    pub index: usize,
    pub name: String,
    pub stain: Option<String>,
    pub range: f64,
}

#[derive(Debug, Clone)]
pub struct ParsedFcs31 {
    pub version: String,
    pub event_count: usize,
    pub channels: Vec<ChannelInfo>,
    pub columns: Vec<Vec<f32>>,
    pub keywords: BTreeMap<String, String>,
    pub little_endian: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelSummary {
    pub name: String,
    pub stain: Option<String>,
    pub range: f64,
    pub min: f64,
    pub max: f64,
    pub mean: f64,
    pub std_dev: f64,
    pub finite_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FcsSummary {
    pub version: String,
    pub event_count: usize,
    pub channel_count: usize,
    pub little_endian: bool,
    pub channels: Vec<ChannelSummary>,
    pub spillover: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Bin2DResult {
    pub bins: usize,
    pub x_min: f32,
    pub x_max: f32,
    pub y_min: f32,
    pub y_max: f32,
    pub counts: Vec<u32>,
    pub max_count: u32,
    pub total_binned: u64,
    pub out_of_range: u64,
}

/// Parses an FCS 3.x float32 listmode file from disk using bounded regular-file I/O and
/// cache-friendly parallel column de-interleaving.
pub fn parse_fcs31_file(path: &Path) -> Result<ParsedFcs31, AccelError> {
    parse_fcs31_file_bounded(path, MAX_FCS_FILE_BYTES)
}

/// Parses an FCS 3.x float32 listmode file with an explicit byte ceiling (128 MiB iPhone / 256 MiB iPad).
pub fn parse_fcs31_file_bounded(path: &Path, max_bytes: u64) -> Result<ParsedFcs31, AccelError> {
    let bytes = read_bounded_regular_file(path, max_bytes)?;
    parse_fcs31_bytes(&bytes)
}

/// Parses an FCS 3.x float32 listmode byte buffer into columnar `Vec<Vec<f32>>` in parallel.
pub fn parse_fcs31_bytes(bytes: &[u8]) -> Result<ParsedFcs31, AccelError> {
    if bytes.len() < 58 {
        return Err(AccelError::InvalidFcs(
            "buffer shorter than 58-byte FCS header".to_string(),
        ));
    }

    let version = std::str::from_utf8(&bytes[0..6])
        .map_err(|_| AccelError::InvalidFcs("non-UTF8 FCS version header".to_string()))?
        .trim()
        .to_string();
    if !is_supported_fcs_version(&version) {
        return Err(AccelError::InvalidFcs(format!(
            "unexpected FCS version magic: {version}"
        )));
    }

    let file_len = bytes.len() as u64;
    let text_start = parse_header_offset_u64(&bytes[10..18])?;
    let text_end = parse_header_offset_u64(&bytes[18..26])?;
    let header_data_start = parse_header_offset_u64(&bytes[26..34])?;
    let header_data_end = parse_header_offset_u64(&bytes[34..42])?;

    if text_start < 58 || text_end < text_start || text_end >= file_len {
        return Err(AccelError::InvalidFcs(
            "invalid TEXT segment offsets".to_string(),
        ));
    }
    let text_len = (text_end - text_start)
        .checked_add(1)
        .ok_or_else(|| AccelError::InvalidFcs("TEXT segment length overflow".to_string()))?;
    if text_len > MAX_FCS_TEXT_BYTES {
        return Err(AccelError::InvalidFcs(format!(
            "TEXT segment exceeds maximum allowed size of {MAX_FCS_TEXT_BYTES} bytes"
        )));
    }

    let mut keywords = parse_fcs_text_keywords(&bytes[text_start as usize..=text_end as usize])?;

    // Parse and merge Supplemental TEXT ($BEGINSTEXT / $ENDSTEXT) if present.
    let stext_bounds = resolve_stext_bounds(&keywords, file_len)?;
    if let Some((st_start, st_end)) = stext_bounds {
        let supp = parse_fcs_text_keywords(&bytes[st_start as usize..=st_end as usize])?;
        for (k, v) in supp {
            keywords.insert(k, v);
        }
    }

    let datatype = keywords
        .get("$DATATYPE")
        .map(|s| s.trim().to_ascii_uppercase())
        .unwrap_or_default();
    if !matches!(datatype.as_str(), "F" | "D" | "I") {
        return Err(AccelError::InvalidFcs(format!(
            "Rayon fast path requires binary $DATATYPE F/D/I, got '{datatype}'"
        )));
    }

    let mode = keywords
        .get("$MODE")
        .map(|s| s.trim().to_ascii_uppercase())
        .unwrap_or_else(|| "L".to_string());
    if mode != "L" {
        return Err(AccelError::InvalidFcs(format!(
            "unsupported $MODE '{mode}', expected listmode 'L'"
        )));
    }

    let par: usize = keywords
        .get("$PAR")
        .ok_or_else(|| AccelError::InvalidFcs("missing $PAR".to_string()))?
        .trim()
        .parse()
        .map_err(|_| AccelError::InvalidFcs("invalid $PAR".to_string()))?;
    if par == 0 || par > MAX_FCS_PAR {
        return Err(AccelError::InvalidFcs(format!(
            "$PAR must be in 1..={MAX_FCS_PAR}, got {par}"
        )));
    }

    let tot: usize = keywords
        .get("$TOT")
        .ok_or_else(|| AccelError::InvalidFcs("missing $TOT".to_string()))?
        .trim()
        .parse()
        .map_err(|_| AccelError::InvalidFcs("invalid $TOT".to_string()))?;

    let little_endian = parse_fcs_byte_order(&keywords)?;
    let (channel_layouts, stride, all_float32) =
        validate_fcs_binary_channels(&keywords, par, &datatype)?;

    let (data_start_u64, _data_end_u64, expected_bytes_u64) = resolve_fcs_data_bounds_with_stride(
        header_data_start,
        header_data_end,
        text_start,
        text_end,
        stext_bounds,
        &keywords,
        tot,
        par,
        stride as u64,
        file_len,
    )?;

    let data_start = usize::try_from(data_start_u64)
        .map_err(|_| AccelError::InvalidFcs("DATA start offset overflow".to_string()))?;
    let expected_bytes = usize::try_from(expected_bytes_u64)
        .map_err(|_| AccelError::InvalidFcs("DATA byte length overflow".to_string()))?;
    let data_end_exclusive = data_start
        .checked_add(expected_bytes)
        .ok_or_else(|| AccelError::InvalidFcs("DATA offset overflow".to_string()))?;

    let channels: Vec<ChannelInfo> = channel_layouts
        .iter()
        .enumerate()
        .map(|(index, layout)| ChannelInfo {
            index,
            name: layout.name.clone(),
            stain: layout.stain.clone(),
            range: layout.range,
        })
        .collect();

    let columns: Vec<Vec<f32>> = if tot == 0 {
        (0..par).map(|_| Vec::new()).collect()
    } else {
        let data_slice = &bytes[data_start..data_end_exclusive];
        const EVENT_CHUNK: usize = 16_384;
        if all_float32 {
            if tot <= EVENT_CHUNK {
                let mut cols: Vec<Vec<f32>> = (0..par).map(|_| Vec::with_capacity(tot)).collect();
                let mut off = 0usize;
                for _ in 0..tot {
                    for col in &mut cols {
                        let raw = [
                            data_slice[off],
                            data_slice[off + 1],
                            data_slice[off + 2],
                            data_slice[off + 3],
                        ];
                        col.push(if little_endian {
                            f32::from_le_bytes(raw)
                        } else {
                            f32::from_be_bytes(raw)
                        });
                        off += 4;
                    }
                }
                cols
            } else {
                // Chunk-parallel sequential decode (1x DRAM pass instead of par*x strided scans).
                let num_chunks = tot.div_ceil(EVENT_CHUNK);
                let chunk_cols: Vec<Vec<Vec<f32>>> = (0..num_chunks)
                    .into_par_iter()
                    .map(|chunk_idx| {
                        let start_ev = chunk_idx * EVENT_CHUNK;
                        let end_ev = (start_ev + EVENT_CHUNK).min(tot);
                        let count = end_ev - start_ev;
                        let mut local: Vec<Vec<f32>> =
                            (0..par).map(|_| Vec::with_capacity(count)).collect();
                        let mut off = start_ev * stride;
                        for _ in 0..count {
                            for col in &mut local {
                                let raw = [
                                    data_slice[off],
                                    data_slice[off + 1],
                                    data_slice[off + 2],
                                    data_slice[off + 3],
                                ];
                                col.push(if little_endian {
                                    f32::from_le_bytes(raw)
                                } else {
                                    f32::from_be_bytes(raw)
                                });
                                off += 4;
                            }
                        }
                        local
                    })
                    .collect();

                let mut cols: Vec<Vec<f32>> = (0..par).map(|_| Vec::with_capacity(tot)).collect();
                for chunk in chunk_cols {
                    for (dest, src) in cols.iter_mut().zip(chunk.into_iter()) {
                        dest.extend_from_slice(&src);
                    }
                }
                cols
            }
        } else if tot <= EVENT_CHUNK {
            let mut cols: Vec<Vec<f32>> = (0..par).map(|_| Vec::with_capacity(tot)).collect();
            let mut off = 0usize;
            for _ in 0..tot {
                for (col, layout) in cols.iter_mut().zip(channel_layouts.iter()) {
                    col.push(decode_fcs_channel_value(
                        data_slice,
                        off,
                        layout,
                        little_endian,
                    ));
                    off += layout.byte_width;
                }
            }
            cols
        } else {
            let num_chunks = tot.div_ceil(EVENT_CHUNK);
            let chunk_cols: Vec<Vec<Vec<f32>>> = (0..num_chunks)
                .into_par_iter()
                .map(|chunk_idx| {
                    let start_ev = chunk_idx * EVENT_CHUNK;
                    let end_ev = (start_ev + EVENT_CHUNK).min(tot);
                    let count = end_ev - start_ev;
                    let mut local: Vec<Vec<f32>> =
                        (0..par).map(|_| Vec::with_capacity(count)).collect();
                    let mut off = start_ev * stride;
                    for _ in 0..count {
                        for (col, layout) in local.iter_mut().zip(channel_layouts.iter()) {
                            col.push(decode_fcs_channel_value(
                                data_slice,
                                off,
                                layout,
                                little_endian,
                            ));
                            off += layout.byte_width;
                        }
                    }
                    local
                })
                .collect();

            let mut cols: Vec<Vec<f32>> = (0..par).map(|_| Vec::with_capacity(tot)).collect();
            for chunk in chunk_cols {
                for (dest, src) in cols.iter_mut().zip(chunk.into_iter()) {
                    dest.extend_from_slice(&src);
                }
            }
            cols
        }
    };

    Ok(ParsedFcs31 {
        version,
        event_count: tot,
        channels,
        columns,
        keywords,
        little_endian,
    })
}

#[derive(Debug, Clone)]
struct WelfordStats {
    min_v: f64,
    max_v: f64,
    mean: f64,
    m2: f64,
    count: usize,
}

impl WelfordStats {
    fn new() -> Self {
        Self {
            min_v: f64::INFINITY,
            max_v: f64::NEG_INFINITY,
            mean: 0.0,
            m2: 0.0,
            count: 0,
        }
    }

    #[inline]
    fn push(&mut self, raw: f32) {
        let v = raw as f64;
        if !v.is_finite() {
            return;
        }
        if v < self.min_v {
            self.min_v = v;
        }
        if v > self.max_v {
            self.max_v = v;
        }
        self.count += 1;
        let delta = v - self.mean;
        self.mean += delta / (self.count as f64);
        let delta2 = v - self.mean;
        self.m2 += delta * delta2;
    }

    fn finish(self) -> (f64, f64, f64, f64, usize) {
        if self.count == 0 {
            return (0.0, 0.0, 0.0, 0.0, 0);
        }
        let std_dev = if self.count > 1 {
            (self.m2 / ((self.count - 1) as f64)).max(0.0).sqrt()
        } else {
            0.0
        };
        (self.min_v, self.max_v, self.mean, std_dev, self.count)
    }
}

/// Computes per-channel summary statistics in parallel using Welford's online algorithm
/// (sample standard deviation with `n - 1` divisor, matching `@flowcyto/cyto-core`).
pub fn summarize_fcs31(parsed: &ParsedFcs31) -> FcsSummary {
    let channel_summaries: Vec<ChannelSummary> = parsed
        .channels
        .par_iter()
        .zip(parsed.columns.par_iter())
        .map(|(meta, col)| {
            let mut acc = WelfordStats::new();
            for &raw in col {
                acc.push(raw);
            }
            let (min_out, max_out, mean, std_dev, count) = acc.finish();

            ChannelSummary {
                name: meta.name.clone(),
                stain: meta.stain.clone(),
                range: meta.range,
                min: min_out,
                max: max_out,
                mean,
                std_dev,
                finite_count: count,
            }
        })
        .collect();

    let spillover = parsed
        .keywords
        .get("$SPILLOVER")
        .or_else(|| parsed.keywords.get("$SPILL"))
        .or_else(|| parsed.keywords.get("SPILL"))
        .cloned();

    FcsSummary {
        version: parsed.version.clone(),
        event_count: parsed.event_count,
        channel_count: parsed.channels.len(),
        little_endian: parsed.little_endian,
        channels: channel_summaries,
        spillover,
    }
}

/// Streams an FCS 3.x float32 listmode file through `FcsStreamReader` in bounded chunks
/// (<= 16 MiB RAM peak) and computes per-channel Welford summary statistics without loading
/// the full event matrix into memory.
pub fn summarize_fcs31_file(path: &Path) -> Result<FcsSummary, AccelError> {
    let mut reader = FcsStreamReader::open_file(path)?;
    let header = reader.header().clone();
    let par = header.channel_count;
    let mut accumulators: Vec<WelfordStats> = (0..par).map(|_| WelfordStats::new()).collect();

    const STREAM_CHUNK_EVENTS: usize = 65_536;
    while let Some(chunk_cols) = reader.read_chunk_columnar(STREAM_CHUNK_EVENTS)? {
        accumulators
            .par_iter_mut()
            .zip(chunk_cols.par_iter())
            .for_each(|(acc, col)| {
                for &raw in col {
                    acc.push(raw);
                }
            });
    }

    let channel_summaries: Vec<ChannelSummary> = accumulators
        .into_iter()
        .enumerate()
        .map(|(idx, acc)| {
            let (min_out, max_out, mean, std_dev, count) = acc.finish();
            ChannelSummary {
                name: header.channel_names[idx].clone(),
                stain: header.channel_stains[idx].clone(),
                range: header.channel_ranges[idx],
                min: min_out,
                max: max_out,
                mean,
                std_dev,
                finite_count: count,
            }
        })
        .collect();

    let spillover = header
        .keywords
        .get("$SPILLOVER")
        .or_else(|| header.keywords.get("$SPILL"))
        .or_else(|| header.keywords.get("SPILL"))
        .cloned();

    Ok(FcsSummary {
        version: header.version,
        event_count: header.event_count,
        channel_count: par,
        little_endian: header.little_endian,
        channels: channel_summaries,
        spillover,
    })
}

fn normalize_axis_range_f64(min_v: f64, max_v: f64) -> (f64, f64) {
    if !min_v.is_finite() || !max_v.is_finite() {
        return (0.0, 1.0);
    }
    let (lo, hi) = if min_v <= max_v {
        (min_v, max_v)
    } else {
        (max_v, min_v)
    };
    if !(hi > lo) {
        let pad = (0.5_f64).max(lo.abs() * 1e-3);
        (lo - pad, hi + pad)
    } else {
        (lo, hi)
    }
}

fn clamp_f64_to_finite_f32(v: f64) -> f32 {
    if !v.is_finite() {
        return 0.0;
    }
    v.clamp(f32::MIN as f64, f32::MAX as f64) as f32
}

/// Rayon-parallel 2D density histogram binner (`bins × bins`, capped at `1..=1024`).
///
/// Output grid is row-major (`counts[by * bins + bx]`), where `bx ∈ [0, bins)` corresponds
/// to X (`[x_min, x_max]`) and `by ∈ [0, bins)` corresponds to Y (`[y_min, y_max]`).
/// Matches `@flowcyto/cyto-core`'s `bin2D` semantics:
/// - Finite out-of-range events are clamped into margin edge bins (`0` / `bins - 1`) while still
///   incrementing `out_of_range`.
/// - Constant axes are padded symmetrically (`[c - pad, c + pad]`) so constant events land in the
///   center bin (`bins / 2`).
/// - Auto-range uses pairwise finite `(x[i], y[i])` filtering and `f64` span arithmetic.
pub fn bin_2d_parallel(
    x: &[f32],
    y: &[f32],
    mask: Option<&[u8]>,
    bins: usize,
    x_range: Option<(f32, f32)>,
    y_range: Option<(f32, f32)>,
) -> Result<Bin2DResult, AccelError> {
    bin_2d_parallel_with_options(x, y, mask, bins, x_range, y_range, true)
}

/// Configurable Rayon-parallel 2D density histogram binner allowing explicit control over
/// `clamp_out_of_range` (`true` = FlowJo / TS `bin2D` margin clamping, `false` = drop out-of-range).
pub fn bin_2d_parallel_with_options(
    x: &[f32],
    y: &[f32],
    mask: Option<&[u8]>,
    bins: usize,
    x_range: Option<(f32, f32)>,
    y_range: Option<(f32, f32)>,
    clamp_out_of_range: bool,
) -> Result<Bin2DResult, AccelError> {
    if x.len() != y.len() {
        return Err(AccelError::InvalidBinParams(format!(
            "x length ({}) != y length ({})",
            x.len(),
            y.len()
        )));
    }
    if let Some(m) = mask {
        if m.len() != x.len() {
            return Err(AccelError::InvalidBinParams(format!(
                "mask length ({}) != event count ({})",
                m.len(),
                x.len()
            )));
        }
    }
    if bins == 0 || bins > MAX_BIN_2D_SIZE {
        return Err(AccelError::InvalidBinParams(format!(
            "bins must be in 1..={MAX_BIN_2D_SIZE}, got {bins}"
        )));
    }

    let auto_ranges = if x_range.is_none() || y_range.is_none() {
        Some(compute_joint_finite_ranges(x, y, mask))
    } else {
        None
    };

    let (x_min_f64, x_max_f64) = match x_range {
        Some((lo, hi)) => {
            if !lo.is_finite() || !hi.is_finite() || hi < lo {
                return Err(AccelError::InvalidBinParams(
                    "x_range must be finite with max >= min".to_string(),
                ));
            }
            normalize_axis_range_f64(lo as f64, hi as f64)
        }
        None => {
            let (auto_x, _) = auto_ranges.unwrap();
            normalize_axis_range_f64(auto_x.0, auto_x.1)
        }
    };

    let (y_min_f64, y_max_f64) = match y_range {
        Some((lo, hi)) => {
            if !lo.is_finite() || !hi.is_finite() || hi < lo {
                return Err(AccelError::InvalidBinParams(
                    "y_range must be finite with max >= min".to_string(),
                ));
            }
            normalize_axis_range_f64(lo as f64, hi as f64)
        }
        None => {
            let (_, auto_y) = auto_ranges.unwrap();
            normalize_axis_range_f64(auto_y.0, auto_y.1)
        }
    };

    let grid_len = bins * bins;
    let x_span = x_max_f64 - x_min_f64;
    let y_span = y_max_f64 - y_min_f64;
    let has_x_span = x_span > 0.0 && x_span.is_finite();
    let has_y_span = y_span > 0.0 && y_span.is_finite();
    let bins_f64 = bins as f64;

    const CHUNK_SIZE: usize = 32_768;
    let n = x.len();
    let num_chunks = n.div_ceil(CHUNK_SIZE);
    let max_bin = (bins - 1) as f64;
    let center_bin = bins / 2;

    let (counts, total_binned, out_of_range) = (0..num_chunks)
        .into_par_iter()
        .fold(
            || (vec![0u32; grid_len], 0u64, 0u64),
            |(mut local_counts, mut local_binned, mut local_oor), chunk_idx| {
                let start = chunk_idx * CHUNK_SIZE;
                let end = (start + CHUNK_SIZE).min(n);

                for i in start..end {
                    if let Some(m) = mask {
                        if m[i] == 0 {
                            continue;
                        }
                    }

                    let xv = x[i];
                    let yv = y[i];
                    if !xv.is_finite() || !yv.is_finite() {
                        local_oor += 1;
                        continue;
                    }

                    let xvf = xv as f64;
                    let yvf = yv as f64;
                    let is_oor =
                        xvf < x_min_f64 || xvf > x_max_f64 || yvf < y_min_f64 || yvf > y_max_f64;
                    if is_oor {
                        local_oor += 1;
                        if !clamp_out_of_range {
                            continue;
                        }
                    }

                    let bx = if has_x_span {
                        let raw = (((xvf - x_min_f64) / x_span) * bins_f64).floor();
                        if !raw.is_finite() || raw <= 0.0 {
                            0
                        } else if raw >= max_bin {
                            bins - 1
                        } else {
                            raw as usize
                        }
                    } else {
                        center_bin.min(bins - 1)
                    };

                    let by = if has_y_span {
                        let raw = (((yvf - y_min_f64) / y_span) * bins_f64).floor();
                        if !raw.is_finite() || raw <= 0.0 {
                            0
                        } else if raw >= max_bin {
                            bins - 1
                        } else {
                            raw as usize
                        }
                    } else {
                        center_bin.min(bins - 1)
                    };

                    local_counts[by * bins + bx] += 1;
                    local_binned += 1;
                }

                (local_counts, local_binned, local_oor)
            },
        )
        .reduce(
            || (vec![0u32; grid_len], 0u64, 0u64),
            |(mut acc_counts, acc_binned, acc_oor), (part_counts, part_binned, part_oor)| {
                for (a, b) in acc_counts.iter_mut().zip(part_counts.iter()) {
                    *a += *b;
                }
                (acc_counts, acc_binned + part_binned, acc_oor + part_oor)
            },
        );

    let max_count = counts.iter().copied().max().unwrap_or(0);

    Ok(Bin2DResult {
        bins,
        x_min: clamp_f64_to_finite_f32(x_min_f64),
        x_max: clamp_f64_to_finite_f32(x_max_f64),
        y_min: clamp_f64_to_finite_f32(y_min_f64),
        y_max: clamp_f64_to_finite_f32(y_max_f64),
        counts,
        max_count,
        total_binned,
        out_of_range,
    })
}

/// Computes pairwise finite `(x_range, y_range)` in parallel, skipping any event where
/// `mask[i] == 0` OR either `x[i]` or `y[i]` is non-finite.
fn compute_joint_finite_ranges(
    x: &[f32],
    y: &[f32],
    mask: Option<&[u8]>,
) -> ((f64, f64), (f64, f64)) {
    const CHUNK_SIZE: usize = 32_768;
    let n = x.len();
    let num_chunks = n.div_ceil(CHUNK_SIZE);

    let (x_lo, x_hi, y_lo, y_hi) = (0..num_chunks)
        .into_par_iter()
        .fold(
            || {
                (
                    f64::INFINITY,
                    f64::NEG_INFINITY,
                    f64::INFINITY,
                    f64::NEG_INFINITY,
                )
            },
            |(mut xl, mut xh, mut yl, mut yh), chunk_idx| {
                let start = chunk_idx * CHUNK_SIZE;
                let end = (start + CHUNK_SIZE).min(n);
                for i in start..end {
                    if let Some(m) = mask {
                        if m[i] == 0 {
                            continue;
                        }
                    }
                    let xv = x[i];
                    let yv = y[i];
                    if xv.is_finite() && yv.is_finite() {
                        let xvf = xv as f64;
                        let yvf = yv as f64;
                        if xvf < xl {
                            xl = xvf;
                        }
                        if xvf > xh {
                            xh = xvf;
                        }
                        if yvf < yl {
                            yl = yvf;
                        }
                        if yvf > yh {
                            yh = yvf;
                        }
                    }
                }
                (xl, xh, yl, yh)
            },
        )
        .reduce(
            || {
                (
                    f64::INFINITY,
                    f64::NEG_INFINITY,
                    f64::INFINITY,
                    f64::NEG_INFINITY,
                )
            },
            |(xl1, xh1, yl1, yh1), (xl2, xh2, yl2, yh2)| {
                (xl1.min(xl2), xh1.max(xh2), yl1.min(yl2), yh1.max(yh2))
            },
        );

    let xr = if x_lo.is_finite() && x_hi.is_finite() {
        (x_lo, x_hi)
    } else {
        (0.0, 1.0)
    };
    let yr = if y_lo.is_finite() && y_hi.is_finite() {
        (y_lo, y_hi)
    } else {
        (0.0, 1.0)
    };
    (xr, yr)
}

/// Deterministic FCS 3.1 float32 binary encoder used by Rust unit tests to match
/// `@flowcyto/cyto-data`'s `encodeSimpleFcs31` format.
#[cfg(test)]
pub(crate) fn encode_test_fcs31(
    channel_names: &[&str],
    columns: &[Vec<f32>],
    little_endian: bool,
) -> Vec<u8> {
    let par = channel_names.len();
    let tot = columns.first().map(|c| c.len()).unwrap_or(0);
    let delimiter = '/';

    let mut kw: BTreeMap<String, String> = BTreeMap::new();
    kw.insert("$BEGINANALYSIS".into(), "0".into());
    kw.insert("$ENDANALYSIS".into(), "0".into());
    kw.insert("$BEGINSTEXT".into(), "0".into());
    kw.insert("$ENDSTEXT".into(), "0".into());
    kw.insert(
        "$BYTEORD".into(),
        if little_endian {
            "1,2,3,4".into()
        } else {
            "4,3,2,1".into()
        },
    );
    kw.insert("$DATATYPE".into(), "F".into());
    kw.insert("$MODE".into(), "L".into());
    kw.insert("$NEXTDATA".into(), "0".into());
    kw.insert("$PAR".into(), par.to_string());
    kw.insert("$TOT".into(), tot.to_string());
    kw.insert("$SYS".into(), "FlowCyto/Rust Test".into());

    for (i, name) in channel_names.iter().enumerate() {
        let idx = i + 1;
        kw.insert(format!("$P{idx}N"), (*name).to_string());
        kw.insert(format!("$P{idx}B"), "32".into());
        kw.insert(format!("$P{idx}E"), "0,0".into());
        kw.insert(format!("$P{idx}R"), "262144".into());
    }

    let escape = |s: &str| s.replace(delimiter, "//");
    let data_byte_len = tot * par * 4;
    let text_start = 256usize;
    let mut begin_data = 0usize;
    let mut end_data = 0usize;
    let mut text_bytes = Vec::new();

    for _ in 0..8 {
        kw.insert("$BEGINDATA".into(), begin_data.to_string());
        kw.insert("$ENDDATA".into(), end_data.to_string());
        let mut text = String::from("/");
        for (k, v) in &kw {
            text.push_str(&escape(k));
            text.push(delimiter);
            text.push_str(&escape(v));
            text.push(delimiter);
        }
        text_bytes = text.into_bytes();
        let text_end = text_start + text_bytes.len() - 1;
        let next_begin = if data_byte_len > 0 { text_end + 1 } else { 0 };
        let next_end = if data_byte_len > 0 {
            next_begin + data_byte_len - 1
        } else {
            0
        };
        if next_begin == begin_data && next_end == end_data {
            break;
        }
        begin_data = next_begin;
        end_data = next_end;
    }

    let text_end = text_start + text_bytes.len() - 1;
    let header_data_overflow = begin_data > 99_999_999 || end_data > 99_999_999;
    let hdr_begin = if header_data_overflow { 0 } else { begin_data };
    let hdr_end = if header_data_overflow { 0 } else { end_data };
    let pad8 = |n: usize| -> String {
        let val = if n > 99_999_999 { 0 } else { n };
        format!("{val:>8}")
    };

    let header = format!(
        "FCS3.1    {}{}{}{}{}{}",
        pad8(text_start),
        pad8(text_end),
        pad8(hdr_begin),
        pad8(hdr_end),
        pad8(0),
        pad8(0)
    );

    let total_len = if data_byte_len > 0 {
        begin_data + data_byte_len
    } else {
        text_end + 1
    };
    let mut out = vec![b' '; total_len];
    out[..header.len()].copy_from_slice(header.as_bytes());
    out[text_start..=text_end].copy_from_slice(&text_bytes);

    let mut off = begin_data;
    for e in 0..tot {
        for col in columns {
            let raw = if little_endian {
                col[e].to_le_bytes()
            } else {
                col[e].to_be_bytes()
            };
            out[off..off + 4].copy_from_slice(&raw);
            off += 4;
        }
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_little_and_big_endian_fcs31_and_unescapes_delimiters() {
        let cols = vec![
            vec![1000.5_f32, 2500.25, -12.75, 262143.0],
            vec![0.0_f32, 42.5, 1024.0, 9999.125],
            vec![1.0_f32, 2.0, 3.0, 4.0],
        ];

        for little in [true, false] {
            let bytes = encode_test_fcs31(&["FSC-A", "CD3-FITC", "Time"], &cols, little);
            let parsed = parse_fcs31_bytes(&bytes).unwrap();
            assert_eq!(parsed.version, "FCS3.1");
            assert_eq!(parsed.event_count, 4);
            assert_eq!(parsed.little_endian, little);
            assert_eq!(parsed.channels.len(), 3);
            assert_eq!(parsed.keywords.get("$SYS").unwrap(), "FlowCyto/Rust Test");
            assert_eq!(parsed.columns, cols);

            let summary = summarize_fcs31(&parsed);
            assert_eq!(summary.event_count, 4);
            assert_eq!(summary.channel_count, 3);
            assert!((summary.channels[2].mean - 2.5).abs() < 1e-12);
            assert!((summary.channels[0].min - (-12.75)).abs() < 1e-6);
            assert!((summary.channels[0].max - 262143.0).abs() < 1e-6);
        }
    }

    #[test]
    fn rayon_bin_2d_matches_sequential_reference_for_256_and_512_grids() {
        // Deterministic LCG generating 200,000 events across multiple Rayon chunks.
        let n = 200_000usize;
        let mut x = Vec::with_capacity(n);
        let mut y = Vec::with_capacity(n);
        let mut mask = Vec::with_capacity(n);
        let mut state: u64 = 0x5EED_F10C_C770_0001;
        let mut next_unit = || -> f32 {
            state = state.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
            ((state >> 40) as f32) / ((1u32 << 24) as f32)
        };

        for i in 0..n {
            x.push(next_unit() * 100.0);
            y.push(next_unit() * 100.0);
            mask.push(if i % 5 == 0 { 0 } else { 1 });
        }
        // Inject edge and invalid values
        x[1] = 100.0;
        y[1] = 100.0;
        x[2] = f32::NAN;
        y[3] = 150.0;

        for bins in [256usize, 512usize] {
            let par_res = bin_2d_parallel(
                &x,
                &y,
                Some(&mask),
                bins,
                Some((0.0, 100.0)),
                Some((0.0, 100.0)),
            )
            .unwrap();

            // Sequential reference calculation (default margin clamping parity with TS bin2D)
            let mut ref_counts = vec![0u32; bins * bins];
            let mut ref_binned = 0u64;
            let mut ref_oor = 0u64;
            let scale = (bins as f64) / 100.0;
            for i in 0..n {
                if mask[i] == 0 {
                    continue;
                }
                let xv = x[i];
                let yv = y[i];
                if !xv.is_finite() || !yv.is_finite() {
                    ref_oor += 1;
                    continue;
                }
                if xv < 0.0 || xv > 100.0 || yv < 0.0 || yv > 100.0 {
                    ref_oor += 1;
                }
                let bx = (((xv as f64) * scale).floor().clamp(0.0, (bins - 1) as f64)) as usize;
                let by = (((yv as f64) * scale).floor().clamp(0.0, (bins - 1) as f64)) as usize;
                ref_counts[by * bins + bx] += 1;
                ref_binned += 1;
            }

            assert_eq!(par_res.counts, ref_counts);
            assert_eq!(par_res.total_binned, ref_binned);
            assert_eq!(par_res.out_of_range, ref_oor);
            assert_eq!(par_res.counts.iter().map(|&c| c as u64).sum::<u64>(), ref_binned);
            assert_eq!(par_res.max_count, *ref_counts.iter().max().unwrap());
            // Exact (100.0, 100.0) and clamped y[3]=150.0 landed in top margin bins.
            assert!(par_res.counts[(bins - 1) * bins + (bins - 1)] >= 1);

            // Opt-out drop mode (clamp_out_of_range = false) drops y[3] = 150.0
            let drop_res = bin_2d_parallel_with_options(
                &x,
                &y,
                Some(&mask),
                bins,
                Some((0.0, 100.0)),
                Some((0.0, 100.0)),
                false,
            )
            .unwrap();
            assert_eq!(drop_res.total_binned, ref_binned - 1);
            assert_eq!(drop_res.out_of_range, ref_oor);
        }
    }

    #[test]
    fn bin_2d_rejects_mismatched_lengths_caps_bins_and_centers_constant_axis() {
        assert!(bin_2d_parallel(&[1.0, 2.0], &[1.0], None, 256, None, None).is_err());
        assert!(bin_2d_parallel(&[1.0], &[1.0], None, 0, None, None).is_err());
        assert!(bin_2d_parallel(&[1.0], &[1.0], None, MAX_BIN_2D_SIZE + 1, None, None).is_err());

        // Constant axis pads [5-0.5, 5+0.5] and [2-0.5, 2+0.5] -> center bin (8, 8) matching TS bin2D.
        let const_res = bin_2d_parallel(&[5.0, 5.0, 5.0], &[2.0, 2.0, 2.0], None, 16, None, None).unwrap();
        assert_eq!(const_res.total_binned, 3);
        assert_eq!(const_res.x_min, 4.5);
        assert_eq!(const_res.x_max, 5.5);
        assert_eq!(const_res.y_min, 1.5);
        assert_eq!(const_res.y_max, 2.5);
        assert_eq!(const_res.counts[8 * 16 + 8], 3);
        assert_eq!(const_res.max_count, 3);
    }

    #[test]
    fn bin_2d_avoids_f32_span_overflow_and_uses_pairwise_finite_auto_range() {
        // f32 subtraction (-2e38 - 2e38) would overflow f32::MAX if not widened to f64 first!
        let wide_res = bin_2d_parallel(
            &[-2e38_f32, 0.0, 2e38_f32],
            &[-2e38_f32, 0.0, 2e38_f32],
            None,
            16,
            Some((-2e38_f32, 2e38_f32)),
            Some((-2e38_f32, 2e38_f32)),
        )
        .unwrap();
        assert_eq!(wide_res.total_binned, 3);
        assert_eq!(wide_res.counts[0], 1);
        assert_eq!(wide_res.counts[8 * 16 + 8], 1);
        assert_eq!(wide_res.counts[15 * 16 + 15], 1);

        // Pairwise finite auto-range must ignore (1e9, NaN) so valid [0, 10] events are not crushed.
        let pair_res = bin_2d_parallel(
            &[0.0, 5.0, 10.0, 1e9],
            &[0.0, 5.0, 10.0, f32::NAN],
            None,
            16,
            None,
            None,
        )
        .unwrap();
        assert_eq!(pair_res.x_min, 0.0);
        assert_eq!(pair_res.x_max, 10.0);
        assert_eq!(pair_res.total_binned, 3);
        assert_eq!(pair_res.out_of_range, 1);
        assert_eq!(pair_res.counts[15 * 16 + 15], 1);
    }

    #[test]
    fn rejects_zero_data_start_and_streams_welford_summary_accurately() {
        // P0: header_data_start == 0 with missing/$BEGINDATA == 0 must NOT parse ASCII header as f32!
        let text = "/$DATATYPE/F/$MODE/L/$PAR/2/$TOT/2/$BYTEORD/1,2,3,4/";
        let text_start = 64usize;
        let text_end = text_start + text.len() - 1;
        let header = format!(
            "FCS3.1    {:>8}{:>8}{:>8}{:>8}{:>8}{:>8}",
            text_start, text_end, 0, 0, 0, 0
        );
        let mut bad = vec![b' '; 256];
        bad[..header.len()].copy_from_slice(header.as_bytes());
        bad[text_start..=text_end].copy_from_slice(text.as_bytes());
        assert!(matches!(
            parse_fcs31_bytes(&bad),
            Err(AccelError::InvalidFcs(_))
        ));

        // High-baseline channel verifies Welford sample std_dev (n-1 divisor) + streaming file parity.
        let cols = vec![
            vec![1_000_001.0_f32, 1_000_002.0, 1_000_003.0],
            vec![10.0_f32, 20.0, 30.0],
        ];
        let bytes = encode_test_fcs31(&["Time", "FSC-A"], &cols, true);
        let parsed = parse_fcs31_bytes(&bytes).unwrap();
        let mem_summary = summarize_fcs31(&parsed);
        assert!((mem_summary.channels[0].mean - 1_000_002.0).abs() < 1e-6);
        assert!((mem_summary.channels[0].std_dev - 1.0).abs() < 1e-6);
        assert!((mem_summary.channels[1].std_dev - 10.0).abs() < 1e-6);

        let dir = tempfile::tempdir().unwrap();
        let fcs_path = dir.path().join("welford.fcs");
        std::fs::write(&fcs_path, &bytes).unwrap();
        let stream_summary = summarize_fcs31_file(&fcs_path).unwrap();
        assert_eq!(stream_summary.event_count, mem_summary.event_count);
        assert_eq!(stream_summary.channel_count, mem_summary.channel_count);
        assert!((stream_summary.channels[0].mean - mem_summary.channels[0].mean).abs() < 1e-9);
        assert!((stream_summary.channels[0].std_dev - mem_summary.channels[0].std_dev).abs() < 1e-9);
        assert!((stream_summary.channels[1].std_dev - mem_summary.channels[1].std_dev).abs() < 1e-9);
    }

    #[test]
    fn parses_fcs31_when_header_data_offset_falls_back_to_begindata_keyword() {
        let cols = vec![vec![12.5_f32, 25.0], vec![99.0_f32, 101.0]];
        let mut bytes = encode_test_fcs31(&["FSC-A", "SSC-A"], &cols, true);
        // Zero out the 8-byte header DATA start/end offsets (bytes 26..42) as required for >99MB FCS files.
        bytes[26..42].copy_from_slice(b"       0       0");

        let parsed = parse_fcs31_bytes(&bytes).unwrap();
        assert_eq!(parsed.event_count, 2);
        assert_eq!(parsed.columns, cols);
    }

    #[test]
    fn rejects_excessive_par_zero_par_and_data_bounds_before_allocating() {
        let make_raw_fcs = |text: &str| -> Vec<u8> {
            let text_start = 64usize;
            let text_bytes = text.as_bytes();
            let text_end = text_start + text_bytes.len() - 1;
            let header = format!(
                "FCS3.1    {:>8}{:>8}{:>8}{:>8}{:>8}{:>8}",
                text_start, text_end, 0, 0, 0, 0
            );
            let mut buf = vec![b' '; text_end + 1];
            buf[..header.len()].copy_from_slice(header.as_bytes());
            buf[text_start..=text_end].copy_from_slice(text_bytes);
            buf
        };

        // $PAR > 4096 with $TOT = 0 must be rejected before Vec::with_capacity(par).
        let huge_par = make_raw_fcs("/$DATATYPE/F/$MODE/L/$PAR/4097/$TOT/0/$BEGINDATA/64/");
        assert!(matches!(
            parse_fcs31_bytes(&huge_par),
            Err(AccelError::InvalidFcs(_))
        ));

        let absurd_par =
            make_raw_fcs("/$DATATYPE/F/$MODE/L/$PAR/1000000000/$TOT/0/$BEGINDATA/64/");
        assert!(matches!(
            parse_fcs31_bytes(&absurd_par),
            Err(AccelError::InvalidFcs(_))
        ));

        // $PAR == 0 must be rejected.
        let zero_par = make_raw_fcs("/$DATATYPE/F/$MODE/L/$PAR/0/$TOT/0/$BEGINDATA/64/");
        assert!(matches!(
            parse_fcs31_bytes(&zero_par),
            Err(AccelError::InvalidFcs(_))
        ));

        // $PAR * $TOT overflow must be rejected cleanly.
        let overflow_tot = make_raw_fcs(&format!(
            "/$DATATYPE/F/$MODE/L/$PAR/16/$TOT/{}/$BEGINDATA/64/",
            usize::MAX
        ));
        assert!(matches!(
            parse_fcs31_bytes(&overflow_tot),
            Err(AccelError::InvalidFcs(_))
        ));

        // Truncated DATA must be rejected before allocating column vectors.
        let truncated = make_raw_fcs("/$DATATYPE/F/$MODE/L/$PAR/4/$TOT/100000/$BEGINDATA/64/");
        assert!(matches!(
            parse_fcs31_bytes(&truncated),
            Err(AccelError::InvalidFcs(_))
        ));
    }

    #[test]
    fn parses_fcs32_mixed_pn_datatype_f_i_d_le_and_be_with_mask_and_scaling() {
        for little_endian in [true, false] {
            let delimiter = '/';
            let mut kw: BTreeMap<String, String> = BTreeMap::new();
            kw.insert("$BEGINANALYSIS".into(), "0".into());
            kw.insert("$ENDANALYSIS".into(), "0".into());
            kw.insert("$BEGINSTEXT".into(), "0".into());
            kw.insert("$ENDSTEXT".into(), "0".into());
            kw.insert(
                "$BYTEORD".into(),
                if little_endian {
                    "1,2,3,4".into()
                } else {
                    "4,3,2,1".into()
                },
            );
            kw.insert("$DATATYPE".into(), "F".into());
            kw.insert("$MODE".into(), "L".into());
            kw.insert("$NEXTDATA".into(), "0".into());
            kw.insert("$PAR".into(), "5".into());
            kw.insert("$TOT".into(), "3".into());

            // P1: float32 ($PnG=4 MUST be ignored on float32!)
            kw.insert("$P1N".into(), "FSC-A".into());
            kw.insert("$P1B".into(), "32".into());
            kw.insert("$P1E".into(), "0,0".into());
            kw.insert("$P1R".into(), "262144".into());
            kw.insert("$P1G".into(), "4".into());
            kw.insert("$P1DATATYPE".into(), "F".into());

            // P2: uint32 ($PnR=4294967296 -> no mask, linear unscaled)
            kw.insert("$P2N".into(), "EventLabel".into());
            kw.insert("$P2B".into(), "32".into());
            kw.insert("$P2E".into(), "0,0".into());
            kw.insert("$P2R".into(), "4294967296".into());
            kw.insert("$P2DATATYPE".into(), "I".into());

            // P3: uint16 with $PnR=1024 (10-bit mask = 0x3FF) and $PnG=2
            kw.insert("$P3N".into(), "ADC-Gain".into());
            kw.insert("$P3B".into(), "16".into());
            kw.insert("$P3E".into(), "0,0".into());
            kw.insert("$P3R".into(), "1024".into());
            kw.insert("$P3G".into(), "2".into());
            kw.insert("$P3DATATYPE".into(), "I".into());

            // P4: uint16 with $PnE=4,1 log amplification ($PnR=1024)
            kw.insert("$P4N".into(), "FL-Log".into());
            kw.insert("$P4B".into(), "16".into());
            kw.insert("$P4E".into(), "4,1".into());
            kw.insert("$P4R".into(), "1024".into());
            kw.insert("$P4DATATYPE".into(), "I".into());

            // P5: float64 ($PnG=5 MUST be ignored on float64!)
            kw.insert("$P5N".into(), "Time-F64".into());
            kw.insert("$P5B".into(), "64".into());
            kw.insert("$P5E".into(), "0,0".into());
            kw.insert("$P5R".into(), "1000000".into());
            kw.insert("$P5G".into(), "5".into());
            kw.insert("$P5DATATYPE".into(), "D".into());

            // Stride = 4 + 4 + 2 + 2 + 8 = 20 bytes per event, 3 events = 60 bytes
            let p1_vals = [1234.5_f32, -42.25_f32, 98765.0_f32];
            let p2_vals = [1_u32, 402_653_272_u32, 3_186_724_541_u32];
            // Upper garbage bits (0xFC00) must be masked off to 10-bit 0x03FF before / 2.0
            let p3_raw = [0xF000_u16 | 100, 0xFC00_u16 | 512, 0x8000_u16 | 1023];
            let p4_raw = [0_u16, 256_u16, 512_u16]; // 10^(4*raw/1024) => 1, 10, 100
            let p5_vals = [0.25_f64, 12345.5_f64, -999.125_f64];

            let mut data_bytes = Vec::with_capacity(60);
            for e in 0..3 {
                if little_endian {
                    data_bytes.extend_from_slice(&p1_vals[e].to_le_bytes());
                    data_bytes.extend_from_slice(&p2_vals[e].to_le_bytes());
                    data_bytes.extend_from_slice(&p3_raw[e].to_le_bytes());
                    data_bytes.extend_from_slice(&p4_raw[e].to_le_bytes());
                    data_bytes.extend_from_slice(&p5_vals[e].to_le_bytes());
                } else {
                    data_bytes.extend_from_slice(&p1_vals[e].to_be_bytes());
                    data_bytes.extend_from_slice(&p2_vals[e].to_be_bytes());
                    data_bytes.extend_from_slice(&p3_raw[e].to_be_bytes());
                    data_bytes.extend_from_slice(&p4_raw[e].to_be_bytes());
                    data_bytes.extend_from_slice(&p5_vals[e].to_be_bytes());
                }
            }

            let text_start = 256usize;
            let mut begin_data = 0usize;
            let mut end_data = 0usize;
            let mut text_bytes = Vec::new();
            for _ in 0..8 {
                kw.insert("$BEGINDATA".into(), begin_data.to_string());
                kw.insert("$ENDDATA".into(), end_data.to_string());
                let mut text = String::from("/");
                for (k, v) in &kw {
                    text.push_str(k);
                    text.push(delimiter);
                    text.push_str(v);
                    text.push(delimiter);
                }
                text_bytes = text.into_bytes();
                let text_end = text_start + text_bytes.len() - 1;
                let next_begin = text_end + 1;
                let next_end = next_begin + data_bytes.len() - 1;
                if next_begin == begin_data && next_end == end_data {
                    break;
                }
                begin_data = next_begin;
                end_data = next_end;
            }
            let text_end = text_start + text_bytes.len() - 1;
            let header = format!(
                "FCS3.2    {:>8}{:>8}{:>8}{:>8}{:>8}{:>8}",
                text_start, text_end, begin_data, end_data, 0, 0
            );
            let mut out = vec![b' '; begin_data + data_bytes.len()];
            out[..header.len()].copy_from_slice(header.as_bytes());
            out[text_start..=text_end].copy_from_slice(&text_bytes);
            out[begin_data..].copy_from_slice(&data_bytes);

            let parsed = parse_fcs31_bytes(&out).unwrap();
            assert_eq!(parsed.version, "FCS3.2");
            assert_eq!(parsed.event_count, 3);
            assert_eq!(parsed.channels.len(), 5);
            assert_eq!(parsed.columns[0], p1_vals);
            assert_eq!(
                parsed.columns[1],
                vec![1_f32, 402_653_272_u32 as f32, 3_186_724_541_u32 as f32]
            );
            assert_eq!(parsed.columns[2], vec![50.0_f32, 256.0_f32, 511.5_f32]);
            assert!((parsed.columns[3][0] - 1.0_f32).abs() < 1e-5);
            assert!((parsed.columns[3][1] - 10.0_f32).abs() < 1e-4);
            assert!((parsed.columns[3][2] - 100.0_f32).abs() < 1e-3);
            assert_eq!(parsed.columns[4], vec![0.25_f32, 12345.5_f32, -999.125_f32]);

            // Verify FcsStreamReader / summarize_fcs31_file parity on mixed-type FCS 3.2
            let dir = tempfile::tempdir().unwrap();
            let fcs_path = dir.path().join("mixed_fcs32.fcs");
            std::fs::write(&fcs_path, &out).unwrap();
            let mem_sum = summarize_fcs31(&parsed);
            let stream_sum = summarize_fcs31_file(&fcs_path).unwrap();
            for c in 0..5 {
                assert!((stream_sum.channels[c].mean - mem_sum.channels[c].mean).abs() < 1e-9);
                assert!((stream_sum.channels[c].min - mem_sum.channels[c].min).abs() < 1e-9);
                assert!((stream_sum.channels[c].max - mem_sum.channels[c].max).abs() < 1e-9);
            }
        }
    }
}
