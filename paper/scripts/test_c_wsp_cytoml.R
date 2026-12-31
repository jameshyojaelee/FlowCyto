#!/usr/bin/env Rscript
# FlowCyto Paper Phase 1B — Test C (R CytoML / flowWorkspace Reference Engine)
#
# Evaluates real FlowJo workspaces with CytoML 2.22.0 / flowWorkspace 4.22.1:
#   1. whitews/FlowKit 8_color_ICS.wsp (raw $FIL error + $FIL-shim evaluation)
#   2. whitews/FlowKit 8_color_ICS_with_ellipse.wsp (raw $FIL error + $FIL-shim evaluation)
#   3. Bioconductor flowWorkspaceData CytoTrol manual.xml (FlowJo v9.5.2, T-cell group)
#   4. Zenodo 19221995 20250815.wsp & 20250307.wsp
#
# Exports exact counts, binary uint8 membership masks, and compensated linear-scale MFIs.

suppressPackageStartupMessages({
  library(flowCore)
  library(flowWorkspace)
  library(CytoML)
  library(jsonlite)
})

DATA_ROOT <- Sys.getenv("FLOWCYTO_PAPER_DATA", unset = file.path(tempdir(), "flowcyto-paper-data"))
WORK_DIR <- file.path(DATA_ROOT, "phase1", "work_cd")
MASK_DIR <- file.path(WORK_DIR, "masks_cml")
dir.create(MASK_DIR, recursive = TRUE, showWarnings = FALSE)

FLOWKIT_8_DIR <- file.path(
  DATA_ROOT,
  "raw",
  "track3_wsp",
  "flowkit",
  "extracted",
  "FlowKit-f2159043b6a56e527d4baacf97490caf8354618e",
  "data",
  "8_color_data_set"
)
CYTOTROL_DIR <- system.file("extdata", package = "flowWorkspaceData")
ZENODO_DIR <- file.path(DATA_ROOT, "raw", "track1_fcs", "zenodo_19221995", "files")

sanitize_id <- function(s) gsub("[^A-Za-z0-9._-]+", "_", as.character(s))

make_fil_shim <- function(wsp_in, wsp_out) {
  txt <- paste(readLines(wsp_in, warn = FALSE), collapse = "\n")
  # Split on <Sample> blocks and inject <Keyword name="$FIL" value="basename(uri)"/> if missing
  parts <- strsplit(txt, "<Sample>", fixed = TRUE)[[1]]
  if (length(parts) > 1) {
    for (i in 2:length(parts)) {
      blk <- parts[i]
      if (!grepl('name="\\$FIL"', blk)) {
        m <- regexec('<DataSet[^>]+uri="([^"]+)"', blk)
        reg <- regmatches(blk, m)[[1]]
        if (length(reg) >= 2) {
          fname <- basename(reg[2])
          blk <- sub("<Keywords>", paste0('<Keywords>\n      <Keyword name="$FIL" value="', fname, '"/>'), blk, fixed = TRUE)
          parts[i] <- blk
        }
      }
    }
    txt <- paste(parts, collapse = "<Sample>")
  }
  writeLines(txt, wsp_out)
  wsp_out
}

extract_gs_results <- function(gs, dataset_key, wsp_path, mask_prefix, raw_error = NULL, shim_used = FALSE) {
  out <- list(
    datasetKey = dataset_key,
    wspPath = wsp_path,
    status = "ok",
    rawErrorWithoutFilShim = raw_error,
    filShimUsed = shim_used,
    samples = list()
  )

  snames <- sampleNames(gs)
  for (sn in snames) {
    gh <- gs[[sn]]
    # Strip trailing _<eventCount> appended by CytoML to match canonical FCS basename
    clean_name <- sub("_[0-9]+$", "", sn)
    # Get linear compensated data (inverse.transform=TRUE undoes logicle/biex back to compensated intensity)
    fr_lin <- gh_pop_get_data(gh, "root", inverse.transform = TRUE)
    mat <- exprs(fr_lin)
    n_events <- nrow(mat)
    cols <- colnames(mat)
    fluor_cols <- cols[!grepl("^(FSC|SSC|Time)", cols, ignore.case = TRUE)]

    nodes <- gs_get_pop_paths(gh, path = "full")
    nodes <- nodes[nodes != "root"]

    gate_rows <- list()
    for (nd in nodes) {
      mask_log <- gh_pop_get_indices(gh, nd)
      mask_raw <- as.raw(as.integer(mask_log))
      cnt <- sum(mask_log)

      parent_nd <- gs_pop_get_parent(gh, nd, path = "full")
      if (parent_nd == "root") {
        parent_cnt <- n_events
      } else {
        parent_cnt <- sum(gh_pop_get_indices(gh, parent_nd))
      }

      mask_file <- file.path(MASK_DIR, paste0(mask_prefix, "__", sanitize_id(clean_name), "__", sanitize_id(nd), ".u8"))
      writeBin(mask_raw, mask_file)

      mfis <- list()
      if (cnt > 0) {
        sub_mat <- mat[mask_log, , drop = FALSE]
        for (ch in fluor_cols) {
          v <- sub_mat[, ch]
          v <- v[is.finite(v)]
          mfis[[ch]] <- if (length(v) > 0) as.numeric(median(v)) else NULL
        }
      }

      gate_rows[[length(gate_rows) + 1]] <- list(
        gateName = basename(nd),
        gatePath = nd,
        parentPath = parent_nd,
        count = as.integer(cnt),
        parentCount = as.integer(parent_cnt),
        pctParent = if (parent_cnt > 0) (cnt / parent_cnt) * 100 else 0,
        pctTotal = if (n_events > 0) (cnt / n_events) * 100 else 0,
        maskFile = mask_file,
        mfis = mfis
      )
    }

    out$samples[[clean_name]] <- list(
      cytoMlSampleName = sn,
      eventCount = as.integer(n_events),
      channels = cols,
      gates = gate_rows
    )
  }
  out
}

datasets <- list()

# 1. 8_color_ICS.wsp
cat("[CytoML Test C] Evaluating 8_color_ICS.wsp...\n")
wsp8 <- file.path(FLOWKIT_8_DIR, "8_color_ICS.wsp")
raw_err_8 <- tryCatch({
  ws_raw <- open_flowjo_xml(wsp8)
  flowjo_to_gatingset(ws_raw, name = "DEN", path = file.path(FLOWKIT_8_DIR, "fcs_files"))
  NULL
}, error = function(e) conditionMessage(e))
shim8 <- make_fil_shim(wsp8, file.path(WORK_DIR, "8_color_ICS_cytoml_fil_shim.wsp"))
ws8 <- open_flowjo_xml(shim8)
gs8 <- flowjo_to_gatingset(ws8, name = "DEN", path = file.path(FLOWKIT_8_DIR, "fcs_files"))
datasets[["8_color_ICS"]] <- extract_gs_results(gs8, "8_color_ICS", wsp8, "8color", raw_error = raw_err_8, shim_used = TRUE)

# 2. 8_color_ICS_with_ellipse.wsp
cat("[CytoML Test C] Evaluating 8_color_ICS_with_ellipse.wsp...\n")
wsp8e <- file.path(FLOWKIT_8_DIR, "8_color_ICS_with_ellipse.wsp")
raw_err_8e <- tryCatch({
  ws_raw <- open_flowjo_xml(wsp8e)
  flowjo_to_gatingset(ws_raw, name = "DEN", path = file.path(FLOWKIT_8_DIR, "fcs_files"))
  NULL
}, error = function(e) conditionMessage(e))
shim8e <- make_fil_shim(wsp8e, file.path(WORK_DIR, "8_color_ICS_with_ellipse_cytoml_fil_shim.wsp"))
ws8e <- open_flowjo_xml(shim8e)
gs8e <- flowjo_to_gatingset(ws8e, name = "DEN", path = file.path(FLOWKIT_8_DIR, "fcs_files"))
datasets[["8_color_ICS_with_ellipse"]] <- extract_gs_results(gs8e, "8_color_ICS_with_ellipse", wsp8e, "8color_ell", raw_error = raw_err_8e, shim_used = TRUE)

# 3. CytoTrol manual.xml (FlowJo v9.5.2, T-cell group, samples 1:2)
cat("[CytoML Test C] Evaluating CytoTrol manual.xml...\n")
wsc <- open_flowjo_xml(file.path(CYTOTROL_DIR, "manual.xml"))
gsc <- flowjo_to_gatingset(wsc, name = "T-cell", subset = 1:2, path = CYTOTROL_DIR)
datasets[["CytoTrol_manual_v9"]] <- extract_gs_results(gsc, "CytoTrol_manual_v9", file.path(CYTOTROL_DIR, "manual.xml"), "cytotrol", raw_error = NULL, shim_used = FALSE)

# 4. Zenodo 19221995 20250815.wsp & 20250307.wsp
for (wf in c("20250815.wsp", "20250307.wsp")) {
  key <- paste0("zenodo_19221995_", sub("\\.wsp$", "", wf))
  wp <- file.path(ZENODO_DIR, wf)
  cat("[CytoML Test C] Attempting", wf, "...\n")
  res <- tryCatch({
    wsz <- open_flowjo_xml(wp)
    gsz <- flowjo_to_gatingset(wsz, name = "All Samples", path = ZENODO_DIR)
    extract_gs_results(gsz, key, wp, sanitize_id(key))
  }, error = function(e) {
    list(datasetKey = key, wspPath = wp, status = "error", error = conditionMessage(e))
  })
  datasets[[key]] <- res
}

payload <- list(
  engine = "CytoML/flowWorkspace",
  versions = list(
    R = R.version.string,
    CytoML = as.character(packageVersion("CytoML")),
    flowWorkspace = as.character(packageVersion("flowWorkspace")),
    flowCore = as.character(packageVersion("flowCore"))
  ),
  datasets = datasets
)

out_path <- file.path(WORK_DIR, "test_c_cytoml.json")
write_json(payload, out_path, auto_unbox = TRUE, pretty = TRUE, digits = 8)
cat("[CytoML Test C] Wrote", out_path, "\n")
