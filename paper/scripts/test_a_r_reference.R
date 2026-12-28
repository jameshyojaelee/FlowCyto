#!/usr/bin/env Rscript
# Test A (R/Bioconductor flowCore reference):
# Reads every file in the manifest with flowCore::read.FCS(..., transformation=FALSE, truncate_max_range=FALSE)
# and also probes dataset=2 for chained multi-dataset files (.lmd) plus transformation="linearize" for integer files
# that use $PnE/$PnG scaling so we can distinguish scaling convention vs binary corruption.

suppressPackageStartupMessages({
  library(flowCore)
  library(jsonlite)
})

args <- commandArgs(trailingOnly = TRUE)
if (length(args) < 2) {
  stop("Usage: Rscript test_a_r_reference.R <manifest_json> <out_dir>")
}

manifest_path <- args[1]
out_dir <- args[2]
dir.create(out_dir, recursive = TRUE, showWarnings = FALSE)
dump_dir <- file.path(out_dir, "r_bins")
dir.create(dump_dir, recursive = TRUE, showWarnings = FALSE)

manifest <- fromJSON(manifest_path, simplifyDataFrame = FALSE)

read_one_dataset <- function(fp, ds_idx, dump_base, do_linearize = FALSE) {
  res <- list(
    dataset_index = ds_idx,
    ok = FALSE,
    error = NULL,
    warnings = character(0),
    event_count = NA_integer_,
    channel_count = NA_integer_,
    channel_names = character(0),
    spillover_kw = NULL,
    spillover_dim = NA_integer_,
    nextdata = NULL,
    datatype = NULL,
    dump_raw_f64 = NULL,
    dump_lin_f64 = NULL
  )
  warns <- character(0)
  ff <- tryCatch(
    withCallingHandlers(
      read.FCS(fp, dataset = ds_idx, transformation = FALSE, truncate_max_range = FALSE, emptyValue = FALSE),
      warning = function(w) {
        warns <<- c(warns, conditionMessage(w))
        invokeRestart("muffleWarning")
      }
    ),
    error = function(e) {
      # Retry with emptyValue=TRUE (flowCore default) if emptyValue=FALSE fails on legacy empty-value headers
      tryCatch(
        withCallingHandlers(
          read.FCS(fp, dataset = ds_idx, transformation = FALSE, truncate_max_range = FALSE, emptyValue = TRUE),
          warning = function(w) {
            warns <<- c(warns, conditionMessage(w))
            invokeRestart("muffleWarning")
          }
        ),
        error = function(e2) {
          res$error <<- paste0("emptyValue=FALSE: ", conditionMessage(e), " | emptyValue=TRUE: ", conditionMessage(e2))
          NULL
        }
      )
    }
  )
  res$warnings <- unique(warns)
  if (is.null(ff)) return(res)

  mat <- exprs(ff)
  kw <- keyword(ff)
  res$ok <- TRUE
  res$event_count <- nrow(mat)
  res$channel_count <- ncol(mat)
  res$channel_names <- as.character(colnames(mat))
  res$nextdata <- if (!is.null(kw[["$NEXTDATA"]])) as.character(kw[["$NEXTDATA"]]) else NULL
  res$datatype <- if (!is.null(kw[["$DATATYPE"]])) as.character(kw[["$DATATYPE"]]) else NULL

  for (sk in c("$SPILLOVER", "$SPILL", "SPILL", "SPILLOVER")) {
    if (!is.null(kw[[sk]])) {
      val <- kw[[sk]]
      res$spillover_kw <- sk
      if (is.matrix(val)) {
        res$spillover_dim <- nrow(val)
      } else if (is.character(val) && nzchar(val)) {
        parts <- strsplit(val, ",")[[1]]
        n <- suppressWarnings(as.integer(trimws(parts[1])))
        if (!is.na(n)) res$spillover_dim <- n
      }
      break
    }
  }

  # Dump column-major float64 binary (R stores matrices column-major natively!)
  raw_path <- paste0(dump_base, "_ds", ds_idx - 1, "_raw.f64")
  con <- file(raw_path, "wb")
  writeBin(as.double(mat), con, size = 8, endian = "little")
  close(con)
  res$dump_raw_f64 <- raw_path

  if (do_linearize) {
    ff_lin <- tryCatch(
      suppressWarnings(read.FCS(fp, dataset = ds_idx, transformation = "linearize-with-PnG-scaling", truncate_max_range = FALSE, emptyValue = FALSE)),
      error = function(e) tryCatch(
        suppressWarnings(read.FCS(fp, dataset = ds_idx, transformation = "linearize-with-PnG-scaling", truncate_max_range = FALSE, emptyValue = TRUE)),
        error = function(e2) NULL
      )
    )
    if (!is.null(ff_lin)) {
      lin_path <- paste0(dump_base, "_ds", ds_idx - 1, "_lin_png.f64")
      con2 <- file(lin_path, "wb")
      writeBin(as.double(exprs(ff_lin)), con2, size = 8, endian = "little")
      close(con2)
      res$dump_lin_f64 <- lin_path
    }
  }

  res
}

out_list <- list()
for (item in manifest$files) {
  id <- item$id
  fp <- item$path
  dump_base <- file.path(dump_dir, id)
  is_lmd <- grepl("\\.lmd$", fp, ignore.case = TRUE)

  ds_list <- list()
  d1 <- read_one_dataset(fp, 1, dump_base, do_linearize = TRUE)
  ds_list[[1]] <- d1

  # Check for chained datasets via $NEXTDATA > 0
  if (isTRUE(d1$ok) && !is.null(d1$nextdata)) {
    nd <- suppressWarnings(as.numeric(trimws(d1$nextdata)))
    if (!is.na(nd) && nd > 0) {
      d2 <- read_one_dataset(fp, 2, dump_base, do_linearize = TRUE)
      if (isTRUE(d2$ok)) {
        ds_list[[2]] <- d2
      }
    }
  }

  out_list[[length(out_list) + 1]] <- list(
    id = id,
    group = item$group,
    path = fp,
    is_lmd = is_lmd,
    dataset_count = length(ds_list),
    datasets = ds_list
  )
}

out_json <- file.path(out_dir, "r_results.json")
write_json(
  list(
    r_version = R.version.string,
    flowCore_version = as.character(packageVersion("flowCore")),
    results = out_list
  ),
  out_json,
  auto_unbox = TRUE,
  pretty = TRUE,
  na = "null"
)
cat("Wrote", length(out_list), "flowCore results to", out_json, "\n")
