//! Pure-Rust, zero-extra-dependency, Rayon-parallel high-dimensional cytometry accelerator.
//!
//! Provides deterministic, thread-count-invariant implementations of:
//! - [`run_flowsom_parallel`]: Batch Self-Organizing Map (SOM) + Ward agglomerative metaclustering.
//! - [`build_knn_nndescent_parallel`]: Exact brute-force (`n_events <= 512`) and deterministic
//!   seeded NN-Descent (`n_events > 512`) approximate k-nearest neighbor graph construction.

use rayon::prelude::*;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::time::Instant;
use thiserror::Error;

/// Minimum allowed SOM grid width/height (`grid_size * grid_size` nodes).
pub const MIN_SOM_GRID_SIZE: usize = 2;
/// Maximum allowed SOM grid width/height (`32 * 32 = 1024` nodes).
pub const MAX_SOM_GRID_SIZE: usize = 32;
/// Maximum allowed FlowSOM training epochs to prevent IPC CPU starvation (P1-FC2-2).
pub const MAX_FLOWSOM_EPOCHS: usize = 200;
/// Maximum allowed kNN degree `k` per event (P1-FC2-2).
pub const MAX_KNN_K: usize = 256;
/// Maximum allowed working kNN graph edge budget (`n_events * max(k, 32)`) (P1-FC2-2).
pub const MAX_KNN_WORK_EDGES: usize = 25_000_000;
/// Event count threshold at or below which exact Rayon brute-force kNN is used.
pub const EXACT_KNN_THRESHOLD: usize = 512;
/// Fixed event chunk size for deterministic parallel FlowSOM reduction.
const FLOWSOM_CHUNK_EVENTS: usize = 1024;
/// Maximum candidate pool size per node per NN-Descent iteration to bound hub degree.
const NNDESCENT_MAX_CANDIDATES: usize = 48;
/// Convergence threshold (fraction of `n_events * work_k` updated edges) for NN-Descent.
const NNDESCENT_DELTA: f64 = 0.001;
/// Minimum internal working degree for NN-Descent so small `k` graphs remain well-connected.
const NNDESCENT_MIN_WORK_K: usize = 12;

/// Errors returned by high-dimensional cytometry acceleration routines.
#[derive(Debug, Error, Clone, PartialEq, Eq)]
pub enum HighDimError {
    #[error(
        "invalid feature matrix shape: n_events ({n_events}) * n_dims ({n_dims}) != features.len() ({actual_len})"
    )]
    ShapeMismatch {
        n_events: usize,
        n_dims: usize,
        actual_len: usize,
    },
    #[error("invalid high-dimensional parameter: {0}")]
    InvalidParameter(String),
    #[error("non-finite feature value at flat index {index}")]
    NonFiniteFeature { index: usize },
}

/// Output of [`run_flowsom_parallel`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FlowSomAccelResult {
    pub grid_size: usize,
    pub meta_clusters: usize,
    pub codebook: Vec<Vec<f32>>,
    pub node_to_cluster: Vec<u16>,
    pub cluster_ids: Vec<u16>,
    pub cluster_sizes: Vec<u32>,
    pub cluster_means: Vec<Vec<f32>>,
    pub elapsed_ms: f64,
}

/// Output of [`build_knn_nndescent_parallel`].
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct KnnGraphResult {
    pub n_events: usize,
    pub k: usize,
    pub indices: Vec<u32>,
    pub distances: Vec<f32>,
    pub elapsed_ms: f64,
}

/// Deterministic SplitMix64 PRNG (zero external dependencies).
#[derive(Debug, Clone)]
pub struct SplitMix64 {
    state: u64,
}

impl SplitMix64 {
    #[inline]
    pub fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    #[inline]
    pub fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        splitmix64_mix(self.state)
    }

    #[inline]
    pub fn next_f64(&mut self) -> f64 {
        // 53 bits of uniform mantissa precision in [0, 1).
        ((self.next_u64() >> 11) as f64) * (1.0 / ((1u64 << 53) as f64))
    }

    /// Unbiased uniform integer in `0..bound`.
    #[inline]
    pub fn gen_range(&mut self, bound: usize) -> usize {
        debug_assert!(bound > 0);
        let bound_u64 = bound as u64;
        let threshold = bound_u64.wrapping_neg() % bound_u64;
        loop {
            let r = self.next_u64();
            if r >= threshold {
                return (r % bound_u64) as usize;
            }
        }
    }
}

#[inline]
fn splitmix64_mix(mut z: u64) -> u64 {
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

#[inline]
fn derive_node_seed(seed: u64, iter: usize, node: usize) -> u64 {
    let mixed_iter = splitmix64_mix((iter as u64).wrapping_add(1).wrapping_mul(0x9E37_79B9_7F4A_7C15));
    let mixed_node = splitmix64_mix((node as u64).wrapping_add(1).wrapping_mul(0xBF58_476D_1CE4_E5B9));
    splitmix64_mix(seed ^ mixed_iter ^ mixed_node)
}

/// Validates row-major matrix shape and ensures every element is finite.
fn validate_feature_matrix(
    features: &[f32],
    n_events: usize,
    n_dims: usize,
) -> Result<(), HighDimError> {
    if n_events == 0 {
        return Err(HighDimError::InvalidParameter(
            "n_events must be >= 1".to_string(),
        ));
    }
    if n_dims == 0 {
        return Err(HighDimError::InvalidParameter(
            "n_dims must be >= 1".to_string(),
        ));
    }
    let expected = n_events
        .checked_mul(n_dims)
        .ok_or_else(|| HighDimError::ShapeMismatch {
            n_events,
            n_dims,
            actual_len: features.len(),
        })?;
    if expected != features.len() {
        return Err(HighDimError::ShapeMismatch {
            n_events,
            n_dims,
            actual_len: features.len(),
        });
    }

    // Parallel scan that deterministically returns the lowest non-finite index if any exist.
    const FINITE_CHUNK: usize = 65_536;
    let first_bad = features
        .par_chunks(FINITE_CHUNK)
        .enumerate()
        .filter_map(|(chunk_idx, chunk)| {
            chunk
                .iter()
                .position(|v| !v.is_finite())
                .map(|offset| chunk_idx * FINITE_CHUNK + offset)
        })
        .min();

    if let Some(index) = first_bad {
        return Err(HighDimError::NonFiniteFeature { index });
    }
    Ok(())
}

#[inline]
fn squared_dist_f32(a: &[f32], b: &[f32]) -> f64 {
    debug_assert_eq!(a.len(), b.len());
    let mut sum0 = 0.0_f64;
    let mut sum1 = 0.0_f64;
    let mut sum2 = 0.0_f64;
    let mut sum3 = 0.0_f64;
    let mut a_chunks = a.chunks_exact(4);
    let mut b_chunks = b.chunks_exact(4);
    for (ac, bc) in (&mut a_chunks).zip(&mut b_chunks) {
        let d0 = ac[0] as f64 - bc[0] as f64;
        let d1 = ac[1] as f64 - bc[1] as f64;
        let d2 = ac[2] as f64 - bc[2] as f64;
        let d3 = ac[3] as f64 - bc[3] as f64;
        sum0 += d0 * d0;
        sum1 += d1 * d1;
        sum2 += d2 * d2;
        sum3 += d3 * d3;
    }
    let mut sum = (sum0 + sum1) + (sum2 + sum3);
    for (&av, &bv) in a_chunks.remainder().iter().zip(b_chunks.remainder().iter()) {
        let d = av as f64 - bv as f64;
        sum += d * d;
    }
    sum
}

#[inline]
fn squared_dist_f32_f64(event: &[f32], node: &[f64]) -> f64 {
    debug_assert_eq!(event.len(), node.len());
    let mut sum0 = 0.0_f64;
    let mut sum1 = 0.0_f64;
    let mut sum2 = 0.0_f64;
    let mut sum3 = 0.0_f64;
    let mut e_chunks = event.chunks_exact(4);
    let mut n_chunks = node.chunks_exact(4);
    for (ec, nc) in (&mut e_chunks).zip(&mut n_chunks) {
        let d0 = ec[0] as f64 - nc[0];
        let d1 = ec[1] as f64 - nc[1];
        let d2 = ec[2] as f64 - nc[2];
        let d3 = ec[3] as f64 - nc[3];
        sum0 += d0 * d0;
        sum1 += d1 * d1;
        sum2 += d2 * d2;
        sum3 += d3 * d3;
    }
    let mut sum = (sum0 + sum1) + (sum2 + sum3);
    for (&ev, &nv) in e_chunks.remainder().iter().zip(n_chunks.remainder().iter()) {
        let d = ev as f64 - nv;
        sum += d * d;
    }
    sum
}

#[inline]
fn squared_dist_f64(a: &[f64], b: &[f64]) -> f64 {
    debug_assert_eq!(a.len(), b.len());
    let mut sum = 0.0_f64;
    for (&av, &bv) in a.iter().zip(b.iter()) {
        let d = av - bv;
        sum += d * d;
    }
    sum
}

#[inline]
fn find_bmu_f64(event: &[f32], codebook_flat: &[f64], n_nodes: usize, n_dims: usize) -> usize {
    let mut best_node = 0usize;
    let mut best_dist = f64::INFINITY;
    for node in 0..n_nodes {
        let start = node * n_dims;
        let dist = squared_dist_f32_f64(event, &codebook_flat[start..start + n_dims]);
        if dist < best_dist {
            best_dist = dist;
            best_node = node;
        }
    }
    best_node
}

/// Deterministic seeded SOM codebook initialization by sampling distinct dataset events
/// (without replacement when `n_events >= n_nodes`, or with replacement otherwise).
fn init_som_codebook(
    features: &[f32],
    n_events: usize,
    n_dims: usize,
    n_nodes: usize,
    seed: u64,
) -> Vec<f64> {
    let mut rng = SplitMix64::new(seed);
    let mut selected = Vec::with_capacity(n_nodes);

    if n_events >= n_nodes {
        // Deterministic sampling without replacement using a small sorted rejection check
        // (n_nodes <= 1024, so linear check is tiny and avoids O(n_events) allocations).
        while selected.len() < n_nodes {
            let idx = rng.gen_range(n_events);
            if !selected.contains(&idx) {
                selected.push(idx);
            }
        }
    } else {
        for i in 0..n_nodes {
            let idx = if i < n_events {
                i
            } else {
                rng.gen_range(n_events)
            };
            selected.push(idx);
        }
    }

    let mut codebook = vec![0.0_f64; n_nodes * n_dims];
    for (node_idx, &event_idx) in selected.iter().enumerate() {
        let src = &features[event_idx * n_dims..(event_idx + 1) * n_dims];
        let dst = &mut codebook[node_idx * n_dims..(node_idx + 1) * n_dims];
        for d in 0..n_dims {
            dst[d] = src[d] as f64;
        }
    }
    codebook
}

/// Deterministic unweighted Ward's agglomerative metaclustering of `n_nodes` SOM codebook vectors
/// into `meta_clusters` clusters (unified with TS `wardMetaclusterUnweighted` and Van Gassen et al.
/// 2015).
///
/// When at least `meta_clusters` SOM nodes are populated (`node_counts[u] > 0`), unweighted Ward
/// clustering (unit weight `1.0` per occupied SOM node, NOT event-count weighted) runs on the
/// populated nodes in full `f64` precision so rare populations on 1 SOM node are preserved rather
/// than swallowed by major clouds, and empty nodes inherit their nearest populated node's
/// metacluster. Otherwise, unweighted Ward clustering runs on all `n_nodes`.
fn ward_metacluster(
    codebook_flat: &[f64],
    node_counts: &[u32],
    n_nodes: usize,
    n_dims: usize,
    meta_clusters: usize,
) -> Vec<u16> {
    let active_nodes: Vec<usize> = (0..n_nodes).filter(|&u| node_counts[u] > 0).collect();
    let use_active_only = active_nodes.len() >= meta_clusters;

    let seed_nodes: Vec<usize> = if use_active_only {
        active_nodes.clone()
    } else {
        (0..n_nodes).collect()
    };

    let m = seed_nodes.len();
    let mut alive = vec![true; m];
    // Unweighted Ward: every SOM node starts with unit weight 1.0 (matches FlowSOM / TS).
    let mut weights: Vec<f64> = vec![1.0_f64; m];
    let mut centroids: Vec<Vec<f64>> = seed_nodes
        .iter()
        .map(|&u| codebook_flat[u * n_dims..(u + 1) * n_dims].to_vec())
        .collect();
    let mut members: Vec<Vec<usize>> = seed_nodes.iter().map(|&u| vec![u]).collect();

    #[inline]
    fn ward_cost(wa: f64, ca: &[f64], wb: f64, cb: &[f64]) -> f64 {
        let factor = (wa * wb) / (wa + wb);
        factor * squared_dist_f64(ca, cb)
    }

    // Maintain each active cluster's cheapest merge partner for fast O(m^2 * D) exact Ward merges.
    let mut best_partner = vec![usize::MAX; m];
    let mut best_cost = vec![f64::INFINITY; m];

    let recompute_best = |i: usize,
                          alive: &[bool],
                          weights: &[f64],
                          centroids: &[Vec<f64>],
                          best_partner: &mut [usize],
                          best_cost: &mut [f64]| {
        let mut bp = usize::MAX;
        let mut bc = f64::INFINITY;
        for j in 0..m {
            if j == i || !alive[j] {
                continue;
            }
            let c = ward_cost(weights[i], &centroids[i], weights[j], &centroids[j]);
            if c < bc || (c == bc && j < bp) {
                bc = c;
                bp = j;
            }
        }
        best_partner[i] = bp;
        best_cost[i] = bc;
    };

    for i in 0..m {
        recompute_best(
            i,
            &alive,
            &weights,
            &centroids,
            &mut best_partner,
            &mut best_cost,
        );
    }

    let mut remaining = m;
    while remaining > meta_clusters {
        // Deterministically find the minimum-cost merge pair (a < b).
        let mut min_cost = f64::INFINITY;
        let mut merge_a = usize::MAX;
        let mut merge_b = usize::MAX;

        for i in 0..m {
            if !alive[i] {
                continue;
            }
            let j = best_partner[i];
            if j == usize::MAX || !alive[j] {
                continue;
            }
            let (lo, hi) = if i < j { (i, j) } else { (j, i) };
            let c = best_cost[i];
            if c < min_cost || (c == min_cost && (lo, hi) < (merge_a, merge_b)) {
                min_cost = c;
                merge_a = lo;
                merge_b = hi;
            }
        }

        if merge_a == usize::MAX || merge_b == usize::MAX {
            break;
        }

        // Merge merge_b into merge_a.
        let wa = weights[merge_a];
        let wb = weights[merge_b];
        let w_new = wa + wb;
        for d in 0..n_dims {
            centroids[merge_a][d] = (wa * centroids[merge_a][d] + wb * centroids[merge_b][d]) / w_new;
        }
        weights[merge_a] = w_new;
        let moved = std::mem::take(&mut members[merge_b]);
        members[merge_a].extend(moved);
        alive[merge_b] = false;
        best_partner[merge_b] = usize::MAX;
        best_cost[merge_b] = f64::INFINITY;
        remaining -= 1;

        // Update cached nearest partners deterministically.
        recompute_best(
            merge_a,
            &alive,
            &weights,
            &centroids,
            &mut best_partner,
            &mut best_cost,
        );
        for k in 0..m {
            if !alive[k] || k == merge_a {
                continue;
            }
            if best_partner[k] == merge_a || best_partner[k] == merge_b {
                recompute_best(
                    k,
                    &alive,
                    &weights,
                    &centroids,
                    &mut best_partner,
                    &mut best_cost,
                );
            } else {
                let c = ward_cost(weights[k], &centroids[k], weights[merge_a], &centroids[merge_a]);
                if c < best_cost[k] || (c == best_cost[k] && merge_a < best_partner[k]) {
                    best_cost[k] = c;
                    best_partner[k] = merge_a;
                }
            }
        }
    }

    // Collect surviving clusters and assign canonical deterministic IDs (descending total event
    // count, tie-break by lowest member SOM node index).
    let mut final_clusters: Vec<(u64, usize, Vec<usize>)> = Vec::with_capacity(meta_clusters);
    for i in 0..m {
        if !alive[i] {
            continue;
        }
        let mut node_list = std::mem::take(&mut members[i]);
        node_list.sort_unstable();
        let total_events: u64 = node_list.iter().map(|&u| node_counts[u] as u64).sum();
        let min_node = node_list[0];
        final_clusters.push((total_events, min_node, node_list));
    }

    final_clusters.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));

    let mut node_to_cluster = vec![u16::MAX; n_nodes];
    for (cluster_idx, (_, _, node_list)) in final_clusters.iter().enumerate() {
        let cid = cluster_idx as u16;
        for &u in node_list {
            node_to_cluster[u] = cid;
        }
    }

    // Assign any inactive SOM nodes to the cluster of their nearest populated codebook node (in f64).
    if use_active_only && active_nodes.len() < n_nodes {
        for u in 0..n_nodes {
            if node_to_cluster[u] != u16::MAX {
                continue;
            }
            let u_vec = &codebook_flat[u * n_dims..(u + 1) * n_dims];
            let mut best_active = active_nodes[0];
            let mut best_dist = f64::INFINITY;
            for &a in &active_nodes {
                let a_vec = &codebook_flat[a * n_dims..(a + 1) * n_dims];
                let d = squared_dist_f64(u_vec, a_vec);
                if d < best_dist || (d == best_dist && a < best_active) {
                    best_dist = d;
                    best_active = a;
                }
            }
            node_to_cluster[u] = node_to_cluster[best_active];
        }
    }

    node_to_cluster
}

/// Runs deterministic Rayon-parallel FlowSOM (batch SOM training + Ward metaclustering).
///
/// Results are bit-identical across runs with the same `seed`, independent of Rayon thread count.
pub fn run_flowsom_parallel(
    features: &[f32],
    n_events: usize,
    n_dims: usize,
    grid_size: usize,
    meta_clusters: usize,
    epochs: usize,
    seed: u64,
) -> Result<FlowSomAccelResult, HighDimError> {
    let start = Instant::now();

    validate_feature_matrix(features, n_events, n_dims)?;
    if !(MIN_SOM_GRID_SIZE..=MAX_SOM_GRID_SIZE).contains(&grid_size) {
        return Err(HighDimError::InvalidParameter(format!(
            "grid_size ({grid_size}) must be within {MIN_SOM_GRID_SIZE}..={MAX_SOM_GRID_SIZE}"
        )));
    }
    let n_nodes = grid_size * grid_size;
    if meta_clusters < 2 || meta_clusters > n_nodes {
        return Err(HighDimError::InvalidParameter(format!(
            "meta_clusters ({meta_clusters}) must be within 2..={n_nodes}"
        )));
    }
    if epochs == 0 || epochs > MAX_FLOWSOM_EPOCHS {
        return Err(HighDimError::InvalidParameter(format!(
            "epochs ({epochs}) must be within 1..={MAX_FLOWSOM_EPOCHS}"
        )));
    }

    // 1. Deterministic seeded initialization.
    let mut codebook_f64 = init_som_codebook(features, n_events, n_dims, n_nodes, seed);

    // Precompute squared 2D lattice distances between all SOM grid nodes.
    let mut grid_dist_sq = vec![0.0_f64; n_nodes * n_nodes];
    for u in 0..n_nodes {
        let ur = (u / grid_size) as f64;
        let uc = (u % grid_size) as f64;
        for v in 0..n_nodes {
            let vr = (v / grid_size) as f64;
            let vc = (v % grid_size) as f64;
            let dr = ur - vr;
            let dc = uc - vc;
            grid_dist_sq[u * n_nodes + v] = dr * dr + dc * dc;
        }
    }

    let r_start = ((grid_size as f64) * 0.5).max(1.0);
    // Decay final neighborhood radius to 0.12 so the closing epoch settles each SOM node onto its
    // own cell centroid rather than allowing dense lattice neighbors to pull rare-pop nodes back.
    let r_end = 0.12_f64;
    let chunk_floats = FLOWSOM_CHUNK_EVENTS * n_dims;

    // 2. Deterministic Rayon-parallel Batch SOM training.
    let mut total_sums = vec![0.0_f64; n_nodes * n_dims];
    let mut total_counts = vec![0_u32; n_nodes];

    for epoch in 0..epochs {
        let t = if epochs <= 1 {
            1.0
        } else {
            epoch as f64 / (epochs - 1) as f64
        };
        let radius = r_start * (r_end / r_start).powf(t);
        let inv_two_sigma_sq = 1.0 / (2.0 * radius * radius);

        // Parallel BMU accumulation over fixed-size event chunks.
        // Collecting into a Vec preserves chunk index order 0..num_chunks so reduction is
        // 100% independent of Rayon thread scheduling.
        let chunk_partials: Vec<(Vec<f64>, Vec<u32>)> = features
            .par_chunks(chunk_floats)
            .map(|chunk| {
                let mut local_sums = vec![0.0_f64; n_nodes * n_dims];
                let mut local_counts = vec![0_u32; n_nodes];
                for event in chunk.chunks_exact(n_dims) {
                    let bmu = find_bmu_f64(event, &codebook_f64, n_nodes, n_dims);
                    local_counts[bmu] += 1;
                    let dst = &mut local_sums[bmu * n_dims..(bmu + 1) * n_dims];
                    for d in 0..n_dims {
                        dst[d] += event[d] as f64;
                    }
                }
                (local_sums, local_counts)
            })
            .collect();

        total_sums.fill(0.0);
        total_counts.fill(0);
        for (local_sums, local_counts) in chunk_partials {
            for u in 0..n_nodes {
                total_counts[u] += local_counts[u];
            }
            for i in 0..total_sums.len() {
                total_sums[i] += local_sums[i];
            }
        }

        // Apply Gaussian neighborhood smoothing across the M SOM nodes.
        let mut next_codebook = codebook_f64.clone();
        for j in 0..n_nodes {
            let mut denom = 0.0_f64;
            let dst = &mut next_codebook[j * n_dims..(j + 1) * n_dims];
            let mut num = vec![0.0_f64; n_dims];
            let row_offset = j * n_nodes;
            for u in 0..n_nodes {
                let c = total_counts[u];
                if c == 0 {
                    continue;
                }
                let h = (-grid_dist_sq[row_offset + u] * inv_two_sigma_sq).exp();
                if h < 1e-12 {
                    continue;
                }
                denom += h * (c as f64);
                let src = &total_sums[u * n_dims..(u + 1) * n_dims];
                for d in 0..n_dims {
                    num[d] += h * src[d];
                }
            }
            if denom > 1e-12 {
                let inv_denom = 1.0 / denom;
                for d in 0..n_dims {
                    dst[d] = num[d] * inv_denom;
                }
            }
        }
        codebook_f64 = next_codebook;
    }

    // 3. Final parallel BMU assignment + deterministic per-node sums/counts in full f64 precision
    // (avoids premature f32 codebook truncation before final BMU and Ward metaclustering, R08-P2-3).
    let final_chunk_results: Vec<(Vec<u16>, Vec<f64>, Vec<u32>)> = features
        .par_chunks(chunk_floats)
        .map(|chunk| {
            let chunk_events = chunk.len() / n_dims;
            let mut bmus = Vec::with_capacity(chunk_events);
            let mut local_sums = vec![0.0_f64; n_nodes * n_dims];
            let mut local_counts = vec![0_u32; n_nodes];
            for event in chunk.chunks_exact(n_dims) {
                let bmu = find_bmu_f64(event, &codebook_f64, n_nodes, n_dims);
                bmus.push(bmu as u16);
                local_counts[bmu] += 1;
                let dst = &mut local_sums[bmu * n_dims..(bmu + 1) * n_dims];
                for d in 0..n_dims {
                    dst[d] += event[d] as f64;
                }
            }
            (bmus, local_sums, local_counts)
        })
        .collect();

    let mut event_bmus = Vec::with_capacity(n_events);
    let mut final_node_sums = vec![0.0_f64; n_nodes * n_dims];
    let mut final_node_counts = vec![0_u32; n_nodes];
    for (bmus, local_sums, local_counts) in final_chunk_results {
        event_bmus.extend(bmus);
        for u in 0..n_nodes {
            final_node_counts[u] += local_counts[u];
        }
        for i in 0..final_node_sums.len() {
            final_node_sums[i] += local_sums[i];
        }
    }

    // 4. Deterministic unweighted Ward agglomerative metaclustering on the f64 SOM codebook.
    let node_to_cluster = ward_metacluster(
        &codebook_f64,
        &final_node_counts,
        n_nodes,
        n_dims,
        meta_clusters,
    );

    // 5. Parallel final BMU -> meta-cluster assignment.
    let cluster_ids: Vec<u16> = event_bmus
        .par_iter()
        .map(|&bmu| node_to_cluster[bmu as usize])
        .collect();

    // 6. Deterministic per-cluster sizes and marker centroids (reduced in ascending node order).
    let mut cluster_sizes = vec![0_u32; meta_clusters];
    let mut cluster_sums = vec![vec![0.0_f64; n_dims]; meta_clusters];
    for u in 0..n_nodes {
        let count = final_node_counts[u];
        if count == 0 {
            continue;
        }
        let cid = node_to_cluster[u] as usize;
        cluster_sizes[cid] += count;
        let src = &final_node_sums[u * n_dims..(u + 1) * n_dims];
        let dst = &mut cluster_sums[cid];
        for d in 0..n_dims {
            dst[d] += src[d];
        }
    }

    let cluster_means: Vec<Vec<f32>> = cluster_sums
        .into_iter()
        .enumerate()
        .map(|(cid, sums)| {
            let sz = cluster_sizes[cid];
            if sz == 0 {
                vec![0.0_f32; n_dims]
            } else {
                let inv = 1.0 / (sz as f64);
                sums.into_iter().map(|s| (s * inv) as f32).collect()
            }
        })
        .collect();

    let codebook: Vec<Vec<f32>> = codebook_f64
        .chunks_exact(n_dims)
        .map(|row| row.iter().map(|&v| v as f32).collect())
        .collect();

    Ok(FlowSomAccelResult {
        grid_size,
        meta_clusters,
        codebook,
        node_to_cluster,
        cluster_ids,
        cluster_sizes,
        cluster_means,
        elapsed_ms: start.elapsed().as_secs_f64() * 1000.0,
    })
}

#[derive(Debug, Clone, Copy)]
struct KnnEntry {
    dist_sq: f64,
    id: u32,
    is_new: bool,
}

#[inline]
fn cmp_dist_id(a_dist: f64, a_id: u32, b_dist: f64, b_id: u32) -> Ordering {
    a_dist.total_cmp(&b_dist).then_with(|| a_id.cmp(&b_id))
}

#[inline]
fn cmp_entry(a: &KnnEntry, b: &KnnEntry) -> Ordering {
    cmp_dist_id(a.dist_sq, a.id, b.dist_sq, b.id)
}

#[inline]
fn clamp_finite_f32(v: f64) -> f32 {
    if !v.is_finite() {
        f32::MAX
    } else {
        (v as f32).clamp(-f32::MAX, f32::MAX)
    }
}

/// Exact Rayon-parallel brute-force k-NN graph for `n_events <= EXACT_KNN_THRESHOLD`.
fn build_knn_exact_parallel(
    features: &[f32],
    n_events: usize,
    n_dims: usize,
    k: usize,
) -> (Vec<u32>, Vec<f32>) {
    let per_event: Vec<(Vec<u32>, Vec<f32>)> = (0..n_events)
        .into_par_iter()
        .map(|i| {
            let xi = &features[i * n_dims..(i + 1) * n_dims];
            let mut candidates: Vec<(f64, u32)> = Vec::with_capacity(n_events - 1);
            for j in 0..n_events {
                if j == i {
                    continue;
                }
                let xj = &features[j * n_dims..(j + 1) * n_dims];
                candidates.push((squared_dist_f32(xi, xj), j as u32));
            }
            if k < candidates.len() {
                candidates.select_nth_unstable_by(k - 1, |a, b| cmp_dist_id(a.0, a.1, b.0, b.1));
                candidates.truncate(k);
            }
            candidates.sort_by(|a, b| cmp_dist_id(a.0, a.1, b.0, b.1));

            let mut idx_row = Vec::with_capacity(k);
            let mut dist_row = Vec::with_capacity(k);
            for (d2, id) in candidates {
                idx_row.push(id);
                dist_row.push(clamp_finite_f32(d2.sqrt()));
            }
            (idx_row, dist_row)
        })
        .collect();

    let mut indices = Vec::with_capacity(n_events * k);
    let mut distances = Vec::with_capacity(n_events * k);
    for (idx_row, dist_row) in per_event {
        indices.extend(idx_row);
        distances.extend(dist_row);
    }
    (indices, distances)
}

/// Deterministic subsample of `slice` to at most `cap` elements using `rng`, preserving
/// sorted ascending order.
fn deterministic_cap_sorted(slice: &[u32], cap: usize, rng: &mut SplitMix64) -> Vec<u32> {
    if slice.len() <= cap {
        return slice.to_vec();
    }
    // Reservoir sampling (Algorithm R) produces an exact uniform subset in O(slice.len()).
    let mut reservoir: Vec<u32> = slice[..cap].to_vec();
    for (idx, &item) in slice.iter().enumerate().skip(cap) {
        let j = rng.gen_range(idx + 1);
        if j < cap {
            reservoir[j] = item;
        }
    }
    reservoir.sort_unstable();
    reservoir
}

/// Builds a deterministic k-nearest neighbor graph using exact Rayon brute-force for
/// `n_events <= 512` and deterministic seeded Rayon-parallel NN-Descent for `n_events > 512`.
///
/// Output is bit-identical across runs with the same `seed`, regardless of Rayon thread count.
pub fn build_knn_nndescent_parallel(
    features: &[f32],
    n_events: usize,
    n_dims: usize,
    k: usize,
    seed: u64,
) -> Result<KnnGraphResult, HighDimError> {
    let start = Instant::now();

    validate_feature_matrix(features, n_events, n_dims)?;
    if k == 0 || k > MAX_KNN_K {
        return Err(HighDimError::InvalidParameter(format!(
            "k ({k}) must be within 1..={MAX_KNN_K}"
        )));
    }
    if n_events < 2 || k >= n_events {
        return Err(HighDimError::InvalidParameter(format!(
            "k ({k}) must be strictly less than n_events ({n_events})"
        )));
    }
    let est_edges = n_events.saturating_mul(k.max(32));
    if est_edges > MAX_KNN_WORK_EDGES {
        return Err(HighDimError::InvalidParameter(format!(
            "kNN graph working edge count ({est_edges}) exceeds safety cap ({MAX_KNN_WORK_EDGES})"
        )));
    }

    if n_events <= EXACT_KNN_THRESHOLD {
        let (indices, distances) = build_knn_exact_parallel(features, n_events, n_dims, k);
        return Ok(KnnGraphResult {
            n_events,
            k,
            indices,
            distances,
            elapsed_ms: start.elapsed().as_secs_f64() * 1000.0,
        });
    }

    let work_k = k.max(NNDESCENT_MIN_WORK_K).min(n_events - 1);
    let max_candidates = work_k.max(NNDESCENT_MAX_CANDIDATES);

    // 1. Deterministic seeded per-node random initialization (thread-count invariant).
    let mut neighbors: Vec<Vec<KnnEntry>> = (0..n_events)
        .into_par_iter()
        .map(|i| {
            let mut rng = SplitMix64::new(derive_node_seed(seed, 0, i));
            let xi = &features[i * n_dims..(i + 1) * n_dims];
            let mut picked: Vec<u32> = Vec::with_capacity(work_k);

            if work_k * 2 < n_events {
                while picked.len() < work_k {
                    let cand = rng.gen_range(n_events) as u32;
                    if cand as usize != i && !picked.contains(&cand) {
                        picked.push(cand);
                    }
                }
            } else {
                // Deterministic Fisher-Yates partial shuffle when work_k is large relative to n_events.
                let mut pool: Vec<u32> = (0..n_events as u32).filter(|&v| v as usize != i).collect();
                for pos in 0..work_k {
                    let swap_idx = pos + rng.gen_range(pool.len() - pos);
                    pool.swap(pos, swap_idx);
                    picked.push(pool[pos]);
                }
            }

            let mut list: Vec<KnnEntry> = picked
                .into_iter()
                .map(|j| {
                    let xj = &features[j as usize * n_dims..(j as usize + 1) * n_dims];
                    KnnEntry {
                        dist_sq: squared_dist_f32(xi, xj),
                        id: j,
                        is_new: true,
                    }
                })
                .collect();
            list.sort_by(cmp_entry);
            list
        })
        .collect();

    let max_iters = ((n_events as f64).log2().ceil() as usize).clamp(10, 20);
    let convergence_limit = ((NNDESCENT_DELTA * (n_events * work_k) as f64).floor() as usize).max(1);

    // 2. Deterministic iterative NN-Descent.
    for iter in 1..=max_iters {
        // Snapshot current worst-neighbor bounds per node for read-only parallel pre-filtering.
        let worst_bounds: Vec<(f64, u32)> = neighbors
            .iter()
            .map(|list| {
                let last = list.last().expect("work_k >= 1");
                (last.dist_sq, last.id)
            })
            .collect();

        // Build forward & reverse new/old lists in deterministic ascending node order.
        let mut fwd_new: Vec<Vec<u32>> = vec![Vec::new(); n_events];
        let mut fwd_old: Vec<Vec<u32>> = vec![Vec::new(); n_events];
        let mut rev_new: Vec<Vec<u32>> = vec![Vec::new(); n_events];
        let mut rev_old: Vec<Vec<u32>> = vec![Vec::new(); n_events];

        for u in 0..n_events {
            let list = &mut neighbors[u];
            let mut new_selected = 0usize;
            for entry in list.iter_mut() {
                let v = entry.id as usize;
                if entry.is_new && new_selected < max_candidates {
                    fwd_new[u].push(entry.id);
                    rev_new[v].push(u as u32);
                    entry.is_new = false;
                    new_selected += 1;
                } else {
                    fwd_old[u].push(entry.id);
                    rev_old[v].push(u as u32);
                }
            }
        }

        // Parallel local-join candidate distance scoring.
        // Each hub `i` emits only proposals that beat the read-only worst_bounds snapshot.
        let hub_proposals: Vec<Vec<(u32, u32, f64)>> = (0..n_events)
            .into_par_iter()
            .map(|i| {
                let mut rng = SplitMix64::new(derive_node_seed(seed, iter, i));
                let mut new_pool = fwd_new[i].clone();
                new_pool.extend(deterministic_cap_sorted(&rev_new[i], max_candidates, &mut rng));
                new_pool.sort_unstable();
                new_pool.dedup();
                if new_pool.is_empty() {
                    return Vec::new();
                }

                let mut old_pool = fwd_old[i].clone();
                old_pool.extend(deterministic_cap_sorted(&rev_old[i], max_candidates, &mut rng));
                old_pool.sort_unstable();
                old_pool.dedup();

                let mut local_out: Vec<(u32, u32, f64)> = Vec::new();

                // New-New pairs.
                for a_idx in 0..new_pool.len() {
                    let u = new_pool[a_idx];
                    let xu = &features[u as usize * n_dims..(u as usize + 1) * n_dims];
                    let (u_worst_d, u_worst_id) = worst_bounds[u as usize];
                    for &v in &new_pool[a_idx + 1..] {
                        let xv = &features[v as usize * n_dims..(v as usize + 1) * n_dims];
                        let d2 = squared_dist_f32(xu, xv);
                        if cmp_dist_id(d2, v, u_worst_d, u_worst_id) == Ordering::Less {
                            local_out.push((u, v, d2));
                        }
                        let (v_worst_d, v_worst_id) = worst_bounds[v as usize];
                        if cmp_dist_id(d2, u, v_worst_d, v_worst_id) == Ordering::Less {
                            local_out.push((v, u, d2));
                        }
                    }
                }

                // New-Old pairs.
                for &u in &new_pool {
                    let xu = &features[u as usize * n_dims..(u as usize + 1) * n_dims];
                    let (u_worst_d, u_worst_id) = worst_bounds[u as usize];
                    for &v in &old_pool {
                        if u == v {
                            continue;
                        }
                        let xv = &features[v as usize * n_dims..(v as usize + 1) * n_dims];
                        let d2 = squared_dist_f32(xu, xv);
                        if cmp_dist_id(d2, v, u_worst_d, u_worst_id) == Ordering::Less {
                            local_out.push((u, v, d2));
                        }
                        let (v_worst_d, v_worst_id) = worst_bounds[v as usize];
                        if cmp_dist_id(d2, u, v_worst_d, v_worst_id) == Ordering::Less {
                            local_out.push((v, u, d2));
                        }
                    }
                }

                local_out
            })
            .collect();

        // Scatter proposals by target node (per-target lists are sorted & deduped next).
        let mut per_target: Vec<Vec<(u32, f64)>> = vec![Vec::new(); n_events];
        for proposals in hub_proposals {
            for (target, cand, d2) in proposals {
                per_target[target as usize].push((cand, d2));
            }
        }

        // Parallel deterministic merge into each target's sorted top-work_k list.
        let total_updates: usize = neighbors
            .par_iter_mut()
            .zip(per_target.par_iter_mut())
            .enumerate()
            .map(|(target, (list, incoming))| {
                if incoming.is_empty() {
                    return 0usize;
                }
                // Deduplicate incoming proposals by candidate id (keep smallest distance),
                // then order by (dist, id) for early-exit top-k merge (R08-P2-3).
                incoming.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.total_cmp(&b.1)));
                incoming.dedup_by_key(|item| item.0);
                incoming.sort_by(|a, b| cmp_dist_id(a.1, a.0, b.1, b.0));

                let mut updates = 0usize;
                for &(cand, d2) in incoming.iter() {
                    if cand as usize == target {
                        continue;
                    }
                    let worst = list.last().expect("work_k >= 1");
                    if cmp_dist_id(d2, cand, worst.dist_sq, worst.id) != Ordering::Less {
                        // Incoming is sorted ascending, so no remaining candidate can enter top-k.
                        break;
                    }
                    if list.iter().any(|e| e.id == cand) {
                        continue;
                    }
                    let new_entry = KnnEntry {
                        dist_sq: d2,
                        id: cand,
                        is_new: true,
                    };
                    let pos = list
                        .binary_search_by(|e| cmp_entry(e, &new_entry))
                        .unwrap_or_else(|p| p);
                    if pos < work_k {
                        list.insert(pos, new_entry);
                        list.truncate(work_k);
                        updates += 1;
                    }
                }
                updates
            })
            .sum();

        if total_updates <= convergence_limit {
            break;
        }
    }

    // 3. Emit flattened top-k neighbor indices and Euclidean distances.
    let mut indices = Vec::with_capacity(n_events * k);
    let mut distances = Vec::with_capacity(n_events * k);
    for list in neighbors {
        for entry in list.into_iter().take(k) {
            indices.push(entry.id);
            distances.push(clamp_finite_f32(entry.dist_sq.sqrt()));
        }
    }

    Ok(KnnGraphResult {
        n_events,
        k,
        indices,
        distances,
        elapsed_ms: start.elapsed().as_secs_f64() * 1000.0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Generates a deterministic 4-cluster Gaussian mixture using Box-Muller on `SplitMix64`.
    fn generate_gaussian_mixture(
        n_events: usize,
        n_dims: usize,
        n_clusters: usize,
        spread: f64,
        seed: u64,
    ) -> (Vec<f32>, Vec<usize>) {
        let mut rng = SplitMix64::new(seed);
        let mut centers = vec![vec![0.0_f64; n_dims]; n_clusters];
        for c in 0..n_clusters {
            for d in 0..n_dims {
                // Place clusters cleanly separated across multiple dimensions.
                let axis_boost = if d % n_clusters == c { 10.0 } else { 0.0 };
                centers[c][d] = axis_boost + (rng.next_f64() - 0.5) * 2.0;
            }
        }

        let mut features = Vec::with_capacity(n_events * n_dims);
        let mut labels = Vec::with_capacity(n_events);
        for i in 0..n_events {
            let c = i % n_clusters;
            labels.push(c);
            let mut d = 0;
            while d < n_dims {
                let u1 = rng.next_f64().max(1e-12);
                let u2 = rng.next_f64();
                let r = (-2.0 * u1.ln()).sqrt();
                let theta = 2.0 * std::f64::consts::PI * u2;
                let z0 = r * theta.cos();
                let z1 = r * theta.sin();
                features.push((centers[c][d] + spread * z0) as f32);
                if d + 1 < n_dims {
                    features.push((centers[c][d + 1] + spread * z1) as f32);
                }
                d += 2;
            }
        }
        (features, labels)
    }

    fn cluster_purity(pred: &[u16], truth: &[usize], k_pred: usize, k_true: usize) -> f64 {
        let mut counts = vec![vec![0usize; k_true]; k_pred];
        for (&p, &t) in pred.iter().zip(truth.iter()) {
            counts[p as usize][t] += 1;
        }
        let correct: usize = counts
            .iter()
            .map(|row| row.iter().copied().max().unwrap_or(0))
            .sum();
        correct as f64 / pred.len() as f64
    }

    #[test]
    fn flowsom_and_knn_are_bit_identical_across_runs_and_thread_counts() {
        let (features_small, _) = generate_gaussian_mixture(300, 8, 4, 0.8, 101);
        let (features_large, _) = generate_gaussian_mixture(700, 8, 4, 0.8, 202);

        let pool_1 = rayon::ThreadPoolBuilder::new()
            .num_threads(1)
            .build()
            .unwrap();
        let pool_4 = rayon::ThreadPoolBuilder::new()
            .num_threads(4)
            .build()
            .unwrap();

        // FlowSOM bit-identical determinism (1 thread vs 4 threads)
        let som_a = pool_1.install(|| {
            run_flowsom_parallel(&features_large, 700, 8, 6, 4, 8, 42).unwrap()
        });
        let som_b = pool_4.install(|| {
            run_flowsom_parallel(&features_large, 700, 8, 6, 4, 8, 42).unwrap()
        });

        assert_eq!(som_a.grid_size, som_b.grid_size);
        assert_eq!(som_a.meta_clusters, som_b.meta_clusters);
        assert_eq!(som_a.node_to_cluster, som_b.node_to_cluster);
        assert_eq!(som_a.cluster_ids, som_b.cluster_ids);
        assert_eq!(som_a.cluster_sizes, som_b.cluster_sizes);
        for (wa, wb) in som_a.codebook.iter().zip(som_b.codebook.iter()) {
            let bits_a: Vec<u32> = wa.iter().map(|v| v.to_bits()).collect();
            let bits_b: Vec<u32> = wb.iter().map(|v| v.to_bits()).collect();
            assert_eq!(bits_a, bits_b, "SOM codebook must be bit-identical");
        }
        for (ma, mb) in som_a.cluster_means.iter().zip(som_b.cluster_means.iter()) {
            let bits_a: Vec<u32> = ma.iter().map(|v| v.to_bits()).collect();
            let bits_b: Vec<u32> = mb.iter().map(|v| v.to_bits()).collect();
            assert_eq!(bits_a, bits_b, "cluster means must be bit-identical");
        }

        // Exact kNN (<= 512) bit-identical determinism
        let knn_small_a = pool_1.install(|| {
            build_knn_nndescent_parallel(&features_small, 300, 8, 10, 99).unwrap()
        });
        let knn_small_b = pool_4.install(|| {
            build_knn_nndescent_parallel(&features_small, 300, 8, 10, 99).unwrap()
        });
        assert_eq!(knn_small_a.indices, knn_small_b.indices);
        assert_eq!(
            knn_small_a.distances.iter().map(|v| v.to_bits()).collect::<Vec<_>>(),
            knn_small_b.distances.iter().map(|v| v.to_bits()).collect::<Vec<_>>()
        );

        // NN-Descent kNN (> 512) bit-identical determinism (1 thread vs 4 threads)
        let knn_large_a = pool_1.install(|| {
            build_knn_nndescent_parallel(&features_large, 700, 8, 15, 777).unwrap()
        });
        let knn_large_b = pool_4.install(|| {
            build_knn_nndescent_parallel(&features_large, 700, 8, 15, 777).unwrap()
        });
        assert_eq!(knn_large_a.indices, knn_large_b.indices);
        assert_eq!(
            knn_large_a.distances.iter().map(|v| v.to_bits()).collect::<Vec<_>>(),
            knn_large_b.distances.iter().map(|v| v.to_bits()).collect::<Vec<_>>()
        );
    }

    #[test]
    fn flowsom_recovers_planted_four_cluster_mixture_above_95_percent_purity() {
        let n_events = 2_000;
        let n_dims = 8;
        let (features, labels) = generate_gaussian_mixture(n_events, n_dims, 4, 1.0, 2026);

        let res = run_flowsom_parallel(&features, n_events, n_dims, 8, 4, 10, 42).unwrap();
        assert_eq!(res.grid_size, 8);
        assert_eq!(res.meta_clusters, 4);
        assert_eq!(res.codebook.len(), 64);
        assert_eq!(res.node_to_cluster.len(), 64);
        assert_eq!(res.cluster_ids.len(), n_events);
        assert_eq!(res.cluster_sizes.len(), 4);
        assert_eq!(res.cluster_means.len(), 4);

        let total_assigned: usize = res.cluster_sizes.iter().map(|&c| c as usize).sum();
        assert_eq!(total_assigned, n_events);

        let purity = cluster_purity(&res.cluster_ids, &labels, 4, 4);
        assert!(
            purity > 0.95,
            "expected >95% FlowSOM clustering purity on 4-cluster mixture, got {:.2}%",
            purity * 100.0
        );
    }

    #[test]
    fn knn_nndescent_exceeds_92_percent_recall_vs_exact_at_n1000() {
        let n_events = 1_000;
        let n_dims = 12;
        let k = 15;
        let (features, _) = generate_gaussian_mixture(n_events, n_dims, 4, 1.2, 31415);

        let approx = build_knn_nndescent_parallel(&features, n_events, n_dims, k, 7).unwrap();
        let (exact_indices, exact_distances) =
            build_knn_exact_parallel(&features, n_events, n_dims, k);

        assert_eq!(approx.n_events, n_events);
        assert_eq!(approx.k, k);
        assert_eq!(approx.indices.len(), n_events * k);
        assert_eq!(approx.distances.len(), n_events * k);

        let mut hits = 0usize;
        for i in 0..n_events {
            let a_idx = &approx.indices[i * k..(i + 1) * k];
            let a_dist = &approx.distances[i * k..(i + 1) * k];
            let e_idx = &exact_indices[i * k..(i + 1) * k];
            let e_max_dist = exact_distances[(i + 1) * k - 1];

            // Verify no self-loops, no duplicate neighbors, and non-decreasing distances.
            for pos in 0..k {
                assert_ne!(a_idx[pos] as usize, i, "self-neighbor found for node {i}");
                if pos > 0 {
                    assert!(
                        a_dist[pos] >= a_dist[pos - 1],
                        "distances must be sorted non-decreasing"
                    );
                }
                for prev in 0..pos {
                    assert_ne!(a_idx[pos], a_idx[prev], "duplicate neighbor for node {i}");
                }
                if e_idx.contains(&a_idx[pos]) || a_dist[pos] <= e_max_dist + 1e-5 {
                    hits += 1;
                }
            }
        }

        let recall = hits as f64 / (n_events * k) as f64;
        assert!(
            recall > 0.92,
            "expected >92% kNN recall at n=1000, got {:.2}%",
            recall * 100.0
        );
    }

    #[test]
    fn flowsom_100k_events_12_markers_completes_with_valid_counts() {
        let n_events = 100_000;
        let n_dims = 12;
        let (features, _) = generate_gaussian_mixture(n_events, n_dims, 4, 1.1, 1337);

        let res = run_flowsom_parallel(&features, n_events, n_dims, 10, 8, 10, 42).unwrap();
        assert_eq!(res.grid_size, 10);
        assert_eq!(res.meta_clusters, 8);
        assert_eq!(res.codebook.len(), 100);
        assert_eq!(res.node_to_cluster.len(), 100);
        assert_eq!(res.cluster_ids.len(), n_events);
        assert_eq!(res.cluster_sizes.len(), 8);
        assert_eq!(res.cluster_means.len(), 8);

        let total_assigned: usize = res.cluster_sizes.iter().map(|&c| c as usize).sum();
        assert_eq!(total_assigned, n_events);
        assert!(res.elapsed_ms > 0.0 && res.elapsed_ms.is_finite());

        for mean in &res.cluster_means {
            assert_eq!(mean.len(), n_dims);
            assert!(mean.iter().all(|v| v.is_finite()));
        }

        eprintln!(
            "[FlowSOM 100k x 12 benchmark] elapsed_ms = {:.2} ms (cluster_sizes = {:?})",
            res.elapsed_ms, res.cluster_sizes
        );
    }

    #[test]
    fn validates_input_shapes_ranges_and_finiteness() {
        // Bad shape
        assert!(matches!(
            run_flowsom_parallel(&[1.0, 2.0, 3.0], 2, 2, 4, 2, 5, 1),
            Err(HighDimError::ShapeMismatch { .. })
        ));
        assert!(matches!(
            build_knn_nndescent_parallel(&[1.0, 2.0, 3.0], 2, 2, 1, 1),
            Err(HighDimError::ShapeMismatch { .. })
        ));

        // Zero dims / zero events
        assert!(matches!(
            run_flowsom_parallel(&[], 0, 4, 4, 2, 5, 1),
            Err(HighDimError::InvalidParameter(_))
        ));
        assert!(matches!(
            run_flowsom_parallel(&[], 4, 0, 4, 2, 5, 1),
            Err(HighDimError::InvalidParameter(_))
        ));
        assert!(matches!(
            build_knn_nndescent_parallel(&[], 4, 0, 1, 1),
            Err(HighDimError::InvalidParameter(_))
        ));

        // Out-of-range grid_size / meta_clusters / epochs
        let ok_data = vec![0.0_f32; 40]; // 10 x 4
        assert!(matches!(
            run_flowsom_parallel(&ok_data, 10, 4, 1, 2, 5, 1),
            Err(HighDimError::InvalidParameter(_))
        ));
        assert!(matches!(
            run_flowsom_parallel(&ok_data, 10, 4, 33, 2, 5, 1),
            Err(HighDimError::InvalidParameter(_))
        ));
        assert!(matches!(
            run_flowsom_parallel(&ok_data, 10, 4, 4, 1, 5, 1),
            Err(HighDimError::InvalidParameter(_))
        ));
        assert!(matches!(
            run_flowsom_parallel(&ok_data, 10, 4, 4, 17, 5, 1),
            Err(HighDimError::InvalidParameter(_))
        ));
        assert!(matches!(
            run_flowsom_parallel(&ok_data, 10, 4, 4, 2, 0, 1),
            Err(HighDimError::InvalidParameter(_))
        ));

        // Invalid k
        assert!(matches!(
            build_knn_nndescent_parallel(&ok_data, 10, 4, 0, 1),
            Err(HighDimError::InvalidParameter(_))
        ));
        assert!(matches!(
            build_knn_nndescent_parallel(&ok_data, 10, 4, 10, 1),
            Err(HighDimError::InvalidParameter(_))
        ));

        // Non-finite features
        let mut bad_nan = ok_data.clone();
        bad_nan[7] = f32::NAN;
        assert_eq!(
            run_flowsom_parallel(&bad_nan, 10, 4, 4, 2, 5, 1),
            Err(HighDimError::NonFiniteFeature { index: 7 })
        );
        let mut bad_inf = ok_data;
        bad_inf[3] = f32::INFINITY;
        assert_eq!(
            build_knn_nndescent_parallel(&bad_inf, 10, 4, 3, 1),
            Err(HighDimError::NonFiniteFeature { index: 3 })
        );

        // P1-FC2-2: epochs > MAX_FLOWSOM_EPOCHS and k > MAX_KNN_K refused cleanly
        let ok_small = vec![1.0_f32; 40];
        assert!(matches!(
            run_flowsom_parallel(&ok_small, 10, 4, 4, 2, MAX_FLOWSOM_EPOCHS + 1, 1),
            Err(HighDimError::InvalidParameter(_))
        ));
        let ok_600 = vec![1.0_f32; 600 * 2];
        assert!(matches!(
            build_knn_nndescent_parallel(&ok_600, 600, 2, MAX_KNN_K + 1, 1),
            Err(HighDimError::InvalidParameter(_))
        ));

        // P1-FC2-2: Extreme finite f32 coordinates whose Euclidean distance exceeds f32::MAX
        // must clamp to finite f32::MAX rather than overflowing to f32::INFINITY (JSON null).
        let extreme = vec![
            -f32::MAX, -f32::MAX,
             f32::MAX,  f32::MAX,
             0.0_f32,   0.0_f32,
        ];
        let knn_extreme = build_knn_nndescent_parallel(&extreme, 3, 2, 2, 42).unwrap();
        assert!(knn_extreme.distances.iter().all(|d| d.is_finite()));
        let json = serde_json::to_string(&knn_extreme).unwrap();
        assert!(!json.contains("null"));
    }

    #[test]
    fn flowsom_unweighted_ward_isolates_rare_0p3pct_population_across_5_seeds() {
        let mut rng = SplitMix64::new(2026);
        let n_events = 10_000usize;
        let n_dims = 10usize;
        let counts_pop = [5_000usize, 3_000, 1_970, 30];
        let mut features = vec![0.0_f32; n_events * n_dims];
        let mut truth = vec![0usize; n_events];

        let next_norm = |r: &mut SplitMix64| -> f64 {
            let u1 = r.next_f64().max(1e-12);
            let u2 = r.next_f64();
            (-2.0 * u1.ln()).sqrt() * (2.0 * std::f64::consts::PI * u2).cos()
        };

        let mut ptr = 0usize;
        for (p, &cnt) in counts_pop.iter().enumerate() {
            for _ in 0..cnt {
                truth[ptr] = p;
                for j in 0..n_dims {
                    let mut mu = 0.0;
                    let mut sd = 1.0;
                    if p == 1 && j == 0 {
                        mu = 6.0;
                    } else if p == 2 && j == 1 {
                        mu = 6.0;
                    } else if p == 3 {
                        sd = 0.5;
                        if j == 2 || j == 3 {
                            mu = 10.0;
                        }
                    }
                    features[ptr * n_dims + j] = (mu + sd * next_norm(&mut rng)) as f32;
                }
                ptr += 1;
            }
        }

        for seed in [1u64, 7, 42, 99, 2026] {
            let res = run_flowsom_parallel(&features, n_events, n_dims, 10, 4, 10, seed).unwrap();
            let mut best_f1 = 0.0_f64;
            for c in 0..4u16 {
                let mut tp = 0usize;
                let mut sz = 0usize;
                for i in 0..n_events {
                    if res.cluster_ids[i] == c {
                        sz += 1;
                        if truth[i] == 3 {
                            tp += 1;
                        }
                    }
                }
                if sz > 0 && tp > 0 {
                    let prec = tp as f64 / sz as f64;
                    let rec = tp as f64 / 30.0;
                    let f1 = 2.0 * prec * rec / (prec + rec);
                    if f1 > best_f1 {
                        best_f1 = f1;
                    }
                }
            }
            assert!(
                best_f1 >= 0.95,
                "seed {seed}: expected rare 0.3% population F1 >= 0.95, got {best_f1:.4}"
            );
        }
    }
}
