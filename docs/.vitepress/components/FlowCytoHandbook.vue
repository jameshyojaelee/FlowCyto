<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { withBase } from 'vitepress';
import HeroCytometryPlate, { type GateStats } from './HeroCytometryPlate.vue';
import CytometryLabs, {
  GUARDRAIL_DEFAULTS,
  type GuardrailMetrics,
  type GuardrailParams,
  type LightboxImage,
  type SpectralMetrics,
  type UnmixMethod,
} from './CytometryLabs.vue';
import {
  CHAPTER_LINKS,
  GUARDRAIL_PRESETS,
  HERO_FACTS,
  MEDIA_CLIPS,
  MIGRATION_ROWS,
  PIPELINE_STAGES,
  QUICKSTART_SURFACES,
  REFERENCE_ITEMS,
  VALIDATION_PROOFS,
  VIGNETTES,
  VIGNETTE_CATEGORIES,
  WHEN_ELSE_ROWS,
  WORKFLOW_OPTIONS,
  type GuardrailPreset,
  type ReferenceTab,
  type SurfaceTab,
  type Vignette,
  type VignetteCategory,
} from '../data/handbookData';

/* ---------- Syntax highlight & copy helpers ---------- */

interface TokenPart {
  cls?: string;
  text: string;
}

function tokenizeLine(line: string): TokenPart[] {
  const trimmed = line.trimStart();
  if (trimmed.startsWith('#') || trimmed.startsWith('//')) {
    return [{ cls: 'tok-com', text: line }];
  }
  const parts: TokenPart[] = [];
  const pattern =
    /("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|--?[a-zA-Z0-9-]+|\b(?:flowcyto|flowcyto-mcp|git|npm|shasum|xattr|sudo|export|import|from|library|print|cat|assert|stopifnot)\b|\b\d+(?:\.\d+)?\b)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(line)) !== null) {
    if (match.index > last) {
      parts.push({ text: line.slice(last, match.index) });
    }
    const tok = match[0];
    let cls = '';
    if (tok.startsWith('"') || tok.startsWith("'")) cls = 'tok-str';
    else if (tok.startsWith('-')) cls = 'tok-flag';
    else if (/^\d/.test(tok)) cls = 'tok-num';
    else cls = 'tok-cmd';
    parts.push({ cls, text: tok });
    last = match.index + tok.length;
  }
  if (last < line.length) {
    parts.push({ text: line.slice(last) });
  }
  return parts.length ? parts : [{ text: line || ' ' }];
}

function highlightCode(code: string): TokenPart[][] {
  return code.split('\n').map(tokenizeLine);
}

const copiedKey = ref<string | null>(null);
let copyTimer = 0;

async function copyText(key: string, text: string): Promise<void> {
  if (typeof navigator === 'undefined') return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    if (typeof document !== 'undefined') {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }
  }
  copiedKey.value = key;
  if (typeof window !== 'undefined') {
    window.clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => {
      if (copiedKey.value === key) copiedKey.value = null;
    }, 1800);
  }
}

function printSheet(): void {
  if (typeof window !== 'undefined') {
    window.print();
  }
}

/* ---------- 1. Hero live plate state ---------- */

const heroStats = ref<GateStats | null>(null);
function onHeroStats(next: GateStats): void {
  heroStats.value = next;
}

/* ---------- 2. Media Theater ---------- */

const activeClipId = ref(MEDIA_CLIPS[0].id);
const activeClip = computed(() => MEDIA_CLIPS.find((c) => c.id === activeClipId.value) ?? MEDIA_CLIPS[0]);
const theaterPaused = ref(false);
const theaterVideoEl = ref<HTMLVideoElement | null>(null);

function selectClip(id: string): void {
  activeClipId.value = id;
  theaterPaused.value = false;
  nextTick(() => {
    const reduced =
      typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (theaterVideoEl.value && activeClip.value.kind === 'video') {
      theaterVideoEl.value.currentTime = 0;
      if (!reduced) {
        const playPromise = theaterVideoEl.value.play();
        if (playPromise && typeof playPromise.catch === 'function') {
          playPromise.catch(() => {
            /* Autoplay may be blocked by browser policy; native controls remain active. */
          });
        }
      }
    }
  });
}

function toggleTheaterPlayback(): void {
  if (activeClip.value.kind === 'video' && theaterVideoEl.value) {
    if (theaterVideoEl.value.paused) {
      theaterVideoEl.value.play().catch(() => {});
      theaterPaused.value = false;
    } else {
      theaterVideoEl.value.pause();
      theaterPaused.value = true;
    }
  } else {
    theaterPaused.value = !theaterPaused.value;
  }
}

/* ---------- 3. Quickstart 4-Surface Switcher ---------- */

const activeSurfaceId = ref<'desktop' | 'web' | 'cli' | 'mcp'>('desktop');
const activeSurfaceIndex = computed(() =>
  Math.max(
    0,
    QUICKSTART_SURFACES.findIndex((s) => s.id === activeSurfaceId.value),
  ),
);
const activeSurface = computed(() => QUICKSTART_SURFACES[activeSurfaceIndex.value]);
const activeSurfaceLines = computed(() => highlightCode(activeSurface.value.code));

/* ---------- 4. How It Works & Spectral Lab ---------- */

const spectralMethod = ref<UnmixMethod>('ols');
const spectralExtractAf = ref(false);
const spectralMetrics = ref<SpectralMetrics | null>(null);

function onSpectralMetrics(next: SpectralMetrics): void {
  spectralMetrics.value = next;
}

/* ---------- 5. Workflow Chooser ---------- */

const activeWorkflowId = ref(WORKFLOW_OPTIONS[0].id);
const activeWorkflow = computed(
  () => WORKFLOW_OPTIONS.find((w) => w.id === activeWorkflowId.value) ?? WORKFLOW_OPTIONS[0],
);
const activeWorkflowLines = computed(() => highlightCode(activeWorkflow.value.firstCommand));

/* ---------- 6. 10 Worked Vignettes (FLIP filter) & Reader Drawer ---------- */

const activeCategory = ref<VignetteCategory>('All');
const filteredVignettes = computed(() =>
  activeCategory.value === 'All'
    ? VIGNETTES
    : VIGNETTES.filter((v) => v.category === activeCategory.value),
);
const vignetteGridEl = ref<HTMLElement | null>(null);

async function setCategory(cat: VignetteCategory): Promise<void> {
  if (cat === activeCategory.value) return;
  const reduced =
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const before = new Map<string, DOMRect>();
  if (!reduced && vignetteGridEl.value) {
    vignetteGridEl.value.querySelectorAll<HTMLElement>('[data-vid]').forEach((el) => {
      const id = el.dataset.vid;
      if (id) before.set(id, el.getBoundingClientRect());
    });
  }
  activeCategory.value = cat;
  await nextTick();
  if (reduced || !vignetteGridEl.value || typeof window === 'undefined') return;
  const cards = Array.from(vignetteGridEl.value.querySelectorAll<HTMLElement>('[data-vid]'));
  const entering: HTMLElement[] = [];
  const moving: HTMLElement[] = [];
  for (const el of cards) {
    const id = el.dataset.vid;
    const prev = id ? before.get(id) : undefined;
    if (!prev) {
      el.classList.add('is-entering');
      entering.push(el);
    } else {
      const now = el.getBoundingClientRect();
      const dx = prev.left - now.left;
      const dy = prev.top - now.top;
      if (Math.abs(dx) > 1 || Math.abs(dy) > 1) {
        el.style.setProperty('--dx', `${dx}px`);
        el.style.setProperty('--dy', `${dy}px`);
        el.classList.add('is-flip');
        moving.push(el);
      }
    }
  }
  if (!moving.length && !entering.length) return;
  void vignetteGridEl.value.offsetHeight;
  requestAnimationFrame(() => {
    for (const el of moving) {
      el.classList.remove('is-flip');
      el.style.removeProperty('--dx');
      el.style.removeProperty('--dy');
    }
    for (const el of entering) {
      el.classList.remove('is-entering');
    }
  });
}

const SURFACE_TABS: { id: SurfaceTab; label: string }[] = [
  { id: 'studio', label: 'Studio' },
  { id: 'cli', label: 'CLI' },
  { id: 'python', label: 'Python' },
  { id: 'r', label: 'R' },
  { id: 'mcp', label: 'MCP' },
];

const drawerOpen = ref(false);
const activeVignetteId = ref<string>(VIGNETTES[0].id);
const activeDrawerSurface = ref<SurfaceTab>('cli');
const drawerShellEl = ref<HTMLElement | null>(null);
const drawerCloseBtn = ref<HTMLButtonElement | null>(null);
let previousFocusEl: HTMLElement | null = null;

function onTablistKey<T extends string>(
  ev: KeyboardEvent,
  ids: readonly T[],
  current: T,
  setter: (next: T) => void,
): void {
  let nextIdx = ids.indexOf(current);
  if (ev.key === 'ArrowRight') nextIdx = (nextIdx + 1) % ids.length;
  else if (ev.key === 'ArrowLeft') nextIdx = (nextIdx - 1 + ids.length) % ids.length;
  else if (ev.key === 'Home') nextIdx = 0;
  else if (ev.key === 'End') nextIdx = ids.length - 1;
  else return;
  ev.preventDefault();
  setter(ids[nextIdx]);
  const container = ev.currentTarget as HTMLElement | null;
  nextTick(() => {
    const tabs = container?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabs?.[nextIdx]?.focus();
  });
}

function onDrawerTab(ev: KeyboardEvent): void {
  if (!drawerOpen.value || !drawerShellEl.value) return;
  const focusables = Array.from(
    drawerShellEl.value.querySelectorAll<HTMLElement>(
      'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
    ),
  ).filter((el) => el.offsetParent !== null);
  if (!focusables.length) {
    ev.preventDefault();
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement as HTMLElement | null;
  if (ev.shiftKey) {
    if (active === first || !active || !drawerShellEl.value.contains(active)) {
      ev.preventDefault();
      last.focus();
    }
  } else if (active === last || !active || !drawerShellEl.value.contains(active)) {
    ev.preventDefault();
    first.focus();
  }
}

const activeVignetteIndex = computed(() =>
  Math.max(
    0,
    VIGNETTES.findIndex((v) => v.id === activeVignetteId.value),
  ),
);
const activeVignette = computed<Vignette>(() => VIGNETTES[activeVignetteIndex.value]);
const activeDrawerSurfaceIdx = computed(() =>
  Math.max(
    0,
    SURFACE_TABS.findIndex((t) => t.id === activeDrawerSurface.value),
  ),
);
const activeDrawerSnippet = computed(() => activeVignette.value.codeBySurface[activeDrawerSurface.value]);
const activeDrawerLines = computed(() => highlightCode(activeDrawerSnippet.value.code));

function openVignette(id: string): void {
  if (!drawerOpen.value && typeof document !== 'undefined') {
    previousFocusEl = document.activeElement as HTMLElement | null;
  }
  activeVignetteId.value = id;
  drawerOpen.value = true;
  nextTick(() => {
    drawerCloseBtn.value?.focus();
  });
}

function closeDrawer(): void {
  drawerOpen.value = false;
  nextTick(() => {
    previousFocusEl?.focus?.();
    previousFocusEl = null;
  });
}

function stepVignette(delta: number): void {
  const nextIdx = activeVignetteIndex.value + delta;
  if (nextIdx >= 0 && nextIdx < VIGNETTES.length) {
    activeVignetteId.value = VIGNETTES[nextIdx].id;
  }
}

/* ---------- 7. Guardrail Lab ---------- */

const guardrailParams = reactive<GuardrailParams>({ ...GUARDRAIL_DEFAULTS });
const guardrailMetrics = ref<GuardrailMetrics | null>(null);
const UNMIX_METHODS: { id: UnmixMethod; label: string }[] = [
  { id: 'ols', label: 'OLS' },
  { id: 'wls', label: 'WLS' },
  { id: 'nnls', label: 'NNLS' },
];

function onGuardrailMetrics(next: GuardrailMetrics): void {
  guardrailMetrics.value = next;
}

function applyGuardrailPreset(preset: GuardrailPreset): void {
  guardrailParams.cofactor = preset.cofactor;
  guardrailParams.logicleW = preset.logicleW;
  guardrailParams.unmixingMethod = preset.unmixingMethod;
  guardrailParams.extractAf = preset.extractAf;
  guardrailParams.qcMadCutoff = preset.qcMadCutoff;
  guardrailParams.minGoodFraction = preset.minGoodFraction;
  guardrailParams.fmoAlpha = preset.fmoAlpha;
}

const guardrailCommandLines = computed(() => [
  {
    key: 'unmix',
    text: `flowcyto unmix aurora.fcs --controls ./refs --method ${guardrailParams.unmixingMethod}${
      guardrailParams.extractAf ? ' --autofluorescence' : ''
    } --out unmixed.fcs`,
  },
  {
    key: 'qc',
    text: `flowcyto qc unmixed.fcs --min-good ${guardrailParams.minGoodFraction.toFixed(2)} --flow-z ${guardrailParams.qcMadCutoff.toFixed(1)} --signal-z ${guardrailParams.qcMadCutoff.toFixed(1)} --json`,
  },
  {
    key: 'gate',
    text: `flowcyto gate unmixed.fcs --workspace study.flowcyto.json --fmo fmo_fitc.fcs --max-fmo-pct ${(guardrailParams.fmoAlpha * 100).toFixed(1)} --json # Workspace transforms: Logicle W=${guardrailParams.logicleW.toFixed(2)}, Arcsinh /${Math.round(guardrailParams.cofactor)}`,
  },
]);

const guardrailCommandRaw = computed(() => guardrailCommandLines.value.map((l) => l.text).join('\n'));
const washedLineKeys = reactive<Record<string, number>>({ unmix: 0, qc: 0, gate: 0 });
let prevCommandTexts: Record<string, string> = {};

watch(
  guardrailCommandLines,
  (lines) => {
    for (const line of lines) {
      if (prevCommandTexts[line.key] && prevCommandTexts[line.key] !== line.text) {
        washedLineKeys[line.key] = (washedLineKeys[line.key] || 0) + 1;
      }
      prevCommandTexts[line.key] = line.text;
    }
  },
  { immediate: true },
);

/* ---------- 8. Audited Validation Explorer & Lightbox Dialog ---------- */

const openProofId = ref<string>(VALIDATION_PROOFS[0].id);
function toggleProof(id: string): void {
  openProofId.value = openProofId.value === id ? '' : id;
}

const lightboxDialog = ref<HTMLDialogElement | null>(null);
const lightboxContent = ref<{ src: string; alt: string; title: string; caption: string }>({
  src: '',
  alt: '',
  title: '',
  caption: '',
});

function openLightbox(img: LightboxImage): void {
  lightboxContent.value = {
    src: img.src,
    alt: img.alt,
    title: img.theme === 'dark' ? 'FlowCyto Studio — Dark Mode' : 'FlowCyto Studio — Light Mode',
    caption: img.alt,
  };
  nextTick(() => {
    if (lightboxDialog.value && !lightboxDialog.value.open) {
      lightboxDialog.value.showModal();
    }
  });
}

function openValidationLightbox(): void {
  lightboxContent.value = {
    src: withBase('/media/validation-benchmark.png'),
    alt: 'FlowCyto numerical validation benchmark figure',
    title: 'FlowCyto Numerical Validation Benchmark',
    caption:
      'Audit suite plot covering FlowJo .wsp and Gating-ML 2.0 parity, Logicle round-trip precision, and spectral unmixing residual reduction. Note: this figure predates the HEAD WLS baseline refresh (current HEAD achieves −91% to −92% RMS reduction; OLS 317.4 → 28.5; WLS without AF 362).',
  };
  nextTick(() => {
    if (lightboxDialog.value && !lightboxDialog.value.open) {
      lightboxDialog.value.showModal();
    }
  });
}

function closeLightbox(): void {
  if (lightboxDialog.value?.open) {
    lightboxDialog.value.close();
  }
}

/* ---------- 10. Searchable Reference Catalog ---------- */

const REF_TABS: { id: ReferenceTab; label: string }[] = [
  { id: 'cli', label: 'CLI Commands (27)' },
  { id: 'mcp', label: 'MCP Tools (29)' },
  { id: 'formats', label: 'Formats (7)' },
  { id: 'exports', label: 'Exports (6)' },
  { id: 'shortcuts', label: 'Shortcuts (14)' },
];

const activeRefTab = ref<ReferenceTab>('cli');
const refQuery = ref('');

const filteredRefItems = computed(() => {
  const q = refQuery.value.trim().toLowerCase();
  return REFERENCE_ITEMS.filter((item) => {
    if (item.tab !== activeRefTab.value) return false;
    if (!q) return true;
    return (
      item.key.toLowerCase().includes(q) ||
      item.description.toLowerCase().includes(q) ||
      item.badge.toLowerCase().includes(q)
    );
  });
});

interface TextRun {
  text: string;
  mark: boolean;
}

function splitHighlight(text: string, query: string): TextRun[] {
  const q = query.trim();
  if (!q) return [{ text, mark: false }];
  const lower = text.toLowerCase();
  const target = q.toLowerCase();
  const runs: TextRun[] = [];
  let start = 0;
  let idx = lower.indexOf(target, start);
  while (idx !== -1) {
    if (idx > start) runs.push({ text: text.slice(start, idx), mark: false });
    runs.push({ text: text.slice(idx, idx + q.length), mark: true });
    start = idx + q.length;
    idx = lower.indexOf(target, start);
  }
  if (start < text.length) runs.push({ text: text.slice(start), mark: false });
  return runs.length ? runs : [{ text, mark: false }];
}

/* ---------- Spotlight Search Modal (Cmd/Ctrl+K) ---------- */

interface SpotlightEntry {
  id: string;
  title: string;
  group: string;
  keywords: string;
  action: () => void;
}

const spotlightDialog = ref<HTMLDialogElement | null>(null);
const spotlightInput = ref<HTMLInputElement | null>(null);
const spotlightQuery = ref('');
const spotlightCursor = ref(0);

function scrollToSection(id: string): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  const el = document.getElementById(id);
  if (!el) return;
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  el.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
  if (!el.hasAttribute('tabindex')) {
    el.setAttribute('tabindex', '-1');
    el.addEventListener(
      'blur',
      () => {
        el.removeAttribute('tabindex');
      },
      { once: true },
    );
  }
  el.focus({ preventScroll: true });
}

function navigateDoc(href: string): void {
  if (typeof window === 'undefined') return;
  window.location.href = withBase(href);
}

const spotlightEntries = computed<SpotlightEntry[]>(() => {
  const entries: SpotlightEntry[] = [
    { id: 'sec-hero', title: 'Live Gating Cascade Plate', group: 'Section', keywords: 'hero gate logicle arcsinh umap', action: () => scrollToSection('top') },
    { id: 'sec-theater', title: 'Video & Feature Animation Theater', group: 'Section', keywords: 'walkthrough reel video demo', action: () => scrollToSection('theater') },
    { id: 'sec-quickstart', title: 'Quickstart (Desktop, Web, CLI, MCP)', group: 'Section', keywords: 'install setup start', action: () => scrollToSection('quickstart') },
    { id: 'sec-spectral', title: 'Spectral Unmixing + AF Interactive Lab', group: 'Section', keywords: 'ols wls nnls autofluorescence rms', action: () => scrollToSection('how-it-works') },
    { id: 'sec-chooser', title: 'Workflow Chooser (Instrument × Goal)', group: 'Section', keywords: 'chooser aurora cytof fortessa wsp', action: () => scrollToSection('chooser') },
    { id: 'sec-guardrails', title: 'Transform, Unmixing & PeacoQC Guardrail Lab', group: 'Section', keywords: 'sliders cofactor logicle mad fmo', action: () => scrollToSection('guardrail-lab') },
    { id: 'sec-validation', title: 'Audited Validation Explorer & Studio Curtain', group: 'Section', keywords: 'benchmark phase2 fcs32 gatingml wsp s8', action: () => scrollToSection('validation') },
    { id: 'sec-tradeoffs', title: 'Honest Caveats & Migration Comparison', group: 'Section', keywords: 'flowjo omiq flowmate easyflowq ruo', action: () => scrollToSection('tradeoffs') },
    { id: 'sec-reference', title: 'Reference Catalog (CLI, MCP, Formats, Shortcuts)', group: 'Section', keywords: 'reference commands tools shortcuts', action: () => scrollToSection('reference') },
  ];

  for (const v of VIGNETTES) {
    entries.push({
      id: `vig-${v.id}`,
      title: v.title,
      group: `Vignette · ${v.category}`,
      keywords: `${v.summary} ${v.modality}`,
      action: () => openVignette(v.id),
    });
  }

  for (const item of REFERENCE_ITEMS) {
    entries.push({
      id: `ref-${item.id}`,
      title: item.key,
      group: item.tab === 'cli' ? 'CLI' : item.tab === 'mcp' ? 'MCP Tool' : item.badge,
      keywords: item.description,
      action: () => {
        activeRefTab.value = item.tab;
        refQuery.value = item.key.replace(/^flowcyto\s+/, '').split(' ')[0];
        scrollToSection('reference');
      },
    });
  }

  for (const ch of CHAPTER_LINKS) {
    entries.push({
      id: `ch-${ch.href}`,
      title: ch.title,
      group: `Chapter · ${ch.section}`,
      keywords: ch.summary,
      action: () => navigateDoc(ch.href),
    });
  }

  return entries;
});

const spotlightResults = computed(() => {
  const q = spotlightQuery.value.trim().toLowerCase();
  if (!q) return spotlightEntries.value.slice(0, 14);
  return spotlightEntries.value
    .filter(
      (e) =>
        e.title.toLowerCase().includes(q) ||
        e.group.toLowerCase().includes(q) ||
        e.keywords.toLowerCase().includes(q),
    )
    .slice(0, 18);
});

watch(spotlightResults, () => {
  spotlightCursor.value = 0;
});

watch(spotlightCursor, () => {
  nextTick(() => {
    spotlightDialog.value
      ?.querySelector<HTMLElement>('[role="option"][aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest' });
  });
});

function openSpotlight(): void {
  spotlightQuery.value = '';
  spotlightCursor.value = 0;
  if (spotlightDialog.value && !spotlightDialog.value.open) {
    spotlightDialog.value.showModal();
    nextTick(() => {
      spotlightInput.value?.focus();
    });
  }
}

function closeSpotlight(): void {
  if (spotlightDialog.value?.open) {
    spotlightDialog.value.close();
  }
}

function runSpotlightItem(entry: SpotlightEntry): void {
  closeSpotlight();
  nextTick(() => entry.action());
}

function onSpotlightKey(ev: KeyboardEvent): void {
  if (ev.key === 'Escape') {
    ev.preventDefault();
    closeSpotlight();
    return;
  }
  const list = spotlightResults.value;
  if (!list.length) return;
  if (ev.key === 'ArrowDown') {
    ev.preventDefault();
    spotlightCursor.value = (spotlightCursor.value + 1) % list.length;
  } else if (ev.key === 'ArrowUp') {
    ev.preventDefault();
    spotlightCursor.value = (spotlightCursor.value - 1 + list.length) % list.length;
  } else if (ev.key === 'Enter') {
    ev.preventDefault();
    runSpotlightItem(list[spotlightCursor.value] ?? list[0]);
  }
}

/* ---------- Scroll progress fallback & global hotkeys ---------- */

const scrollProgress = ref(0);

function onScroll(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;
  const max = document.documentElement.scrollHeight - window.innerHeight;
  scrollProgress.value = max > 0 ? Math.min(1, Math.max(0, window.scrollY / max)) : 0;
}

function onGlobalKey(ev: KeyboardEvent): void {
  if ((ev.metaKey || ev.ctrlKey) && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === 'k') {
    if (typeof document !== 'undefined' && document.querySelector('.VPLocalSearchBox')) {
      return;
    }
    ev.preventDefault();
    ev.stopPropagation();
    if (spotlightDialog.value?.open) closeSpotlight();
    else openSpotlight();
    return;
  }
  if (
    ev.key === '/' &&
    !ev.metaKey &&
    !ev.ctrlKey &&
    !ev.altKey &&
    (lightboxDialog.value?.open || spotlightDialog.value?.open || drawerOpen.value)
  ) {
    const tag = (ev.target as HTMLElement | null)?.tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA') {
      ev.stopPropagation();
    }
    return;
  }
  if (ev.key === 'Escape') {
    if (lightboxDialog.value?.open) {
      ev.preventDefault();
      ev.stopPropagation();
      closeLightbox();
    } else if (spotlightDialog.value?.open) {
      ev.preventDefault();
      ev.stopPropagation();
      closeSpotlight();
    } else if (drawerOpen.value) {
      ev.preventDefault();
      ev.stopPropagation();
      closeDrawer();
    }
  }
}

onMounted(() => {
  onScroll();
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('keydown', onGlobalKey, true);
});

onBeforeUnmount(() => {
  if (typeof window !== 'undefined') {
    window.clearTimeout(copyTimer);
    window.removeEventListener('scroll', onScroll);
    window.removeEventListener('keydown', onGlobalKey, true);
  }
});
</script>

<template>
  <main class="fc-handbook">
    <div class="fc-scroll-progress" :style="{ '--fc-progress': scrollProgress }" aria-hidden="true" />

    <div class="fc-screen-sections" :inert="drawerOpen || undefined">
    <!-- 1. Editorial Hero + Live HeroCytometryPlate -->
    <header id="top" class="fc-hero">
      <div class="fc-wrap">
        <div class="fc-hero-copy">
          <h1>Open-source, <span>local-first</span> cytometry.</h1>
          <p>
            One deterministic MIT engine (<code>@flowcyto/cyto-core</code>) across Desktop, Web, CLI,
            and 29 local MCP tools — for conventional flow, full-spectrum unmixing + AF, and CyTOF.
            Drag any gate vertex to watch downstream populations update live.
          </p>
          <div class="fc-hero-actions">
            <a class="fc-btn is-primary" :href="withBase('/guide/quickstart')">5-Minute Quickstart</a>
            <a class="fc-btn" href="#guardrail-lab">Guardrail Lab</a>
            <button
              type="button"
              class="fc-btn"
              data-testid="spotlight-trigger"
              @click="openSpotlight"
            >
              Search <kbd class="fc-kbd">⌘K</kbd>
            </button>
            <button type="button" class="fc-btn" @click="printSheet">Print Sheet</button>
          </div>
          <dl class="fc-hero-facts" aria-label="Audited benchmark highlights">
            <div v-for="fact in HERO_FACTS" :key="fact.label">
              <dt>{{ fact.label }}</dt>
              <dd>{{ fact.value }}</dd>
            </div>
          </dl>
          <p class="fc-fine" style="margin-top: 12px">
            Metrics audited from <code>phase2_post_fix.json</code> &amp; PBMC round-trips. The live
            plate runs seeded <strong>simulated</strong> PBMC events in your browser.
          </p>
        </div>

        <HeroCytometryPlate
          initial-view="cascade"
          initial-transform="logicle"
          :autoplay="true"
          :seed="20"
          @stats="onHeroStats"
        />
      </div>
    </header>

    <!-- 2. Video & Feature Animation Theater -->
    <section id="theater" class="fc-section">
      <div class="fc-wrap">
        <div class="fc-section-head">
          <h2>See FlowCyto in action</h2>
          <p>
            Switch between the 1080p walkthrough, launch reel, and focused feature clips. Reduced-motion
            preferences automatically substitute crisp still frames.
          </p>
        </div>

        <div class="fc-media-theater" data-testid="media-theater">
          <div class="fc-media-stage">
            <template v-if="activeClip.kind === 'video'">
              <video
                ref="theaterVideoEl"
                :key="activeClip.id"
                class="is-motion"
                :src="withBase(activeClip.src)"
                :poster="withBase(activeClip.posterSrc || activeClip.stillSrc)"
                controls
                muted
                playsinline
                preload="metadata"
              />
              <img
                class="is-still"
                :src="withBase(activeClip.stillSrc)"
                :alt="activeClip.alt"
                width="1440"
                height="810"
              />
            </template>
            <template v-else>
              <img
                v-if="!theaterPaused"
                :key="`${activeClip.id}-anim`"
                class="is-motion"
                :src="withBase(activeClip.src)"
                :alt="activeClip.alt"
                width="1440"
                height="810"
              />
              <img
                v-else
                :key="`${activeClip.id}-paused`"
                class="is-motion"
                :src="withBase(activeClip.stillSrc)"
                :alt="`${activeClip.alt} (still frame)`"
                width="1440"
                height="810"
              />
              <img
                class="is-still"
                :src="withBase(activeClip.stillSrc)"
                :alt="activeClip.alt"
                width="1440"
                height="810"
              />
              <button
                type="button"
                class="fc-media-play"
                :aria-pressed="theaterPaused"
                data-testid="theater-pause-toggle"
                @click="toggleTheaterPlayback"
              >
                {{ theaterPaused ? 'Play animation' : 'Show still frame' }}
              </button>
            </template>
          </div>

          <div class="fc-media-clips" role="group" aria-label="Feature recordings">
            <button
              v-for="clip in MEDIA_CLIPS"
              :key="clip.id"
              type="button"
              :aria-pressed="activeClipId === clip.id"
              :data-testid="`theater-clip-${clip.id}`"
              @click="selectClip(clip.id)"
            >
              <b>{{ clip.title }}</b>
              <span>{{ clip.subtitle }}</span>
            </button>
          </div>

          <div class="fc-media-caption">
            {{ activeClip.caption }}
            <a class="fc-link" :href="withBase(activeClip.deepLink)" style="margin-left: 8px">
              {{ activeClip.deepLinkLabel }} →
            </a>
          </div>
        </div>
      </div>
    </section>

    <!-- 3. Quickstart 4-Surface Switcher -->
    <section id="quickstart" class="fc-section is-alt">
      <div class="fc-wrap">
        <div class="fc-section-head">
          <h2>Start on the surface that fits your lab</h2>
          <p>
            Desktop App, zero-install Web Studio, headless <code>flowcyto</code> CLI, and local MCP
            server execute the exact same pure-TypeScript cytometry engine.
          </p>
        </div>

        <div
          class="fc-segmented has-thumb"
          role="tablist"
          aria-label="Quickstart surface"
          data-testid="quickstart-surface-toggle"
          style="margin-bottom: 24px"
          @keydown="
            onTablistKey(
              $event,
              QUICKSTART_SURFACES.map((s) => s.id),
              activeSurfaceId,
              (id) => (activeSurfaceId = id),
            )
          "
        >
          <span
            class="seg-thumb glide"
            aria-hidden="true"
            :style="{ '--seg-w': '25%', '--seg-x': `${activeSurfaceIndex * 100}%` }"
          />
          <button
            v-for="surface in QUICKSTART_SURFACES"
            :id="`qs-tab-${surface.id}`"
            :key="surface.id"
            type="button"
            role="tab"
            :tabindex="activeSurfaceId === surface.id ? 0 : -1"
            :aria-selected="activeSurfaceId === surface.id"
            :aria-controls="`qs-panel-${surface.id}`"
            :data-testid="`quickstart-surface-${surface.id}`"
            @click="activeSurfaceId = surface.id"
          >
            {{ surface.label }}
          </button>
        </div>

        <div
          :id="`qs-panel-${activeSurface.id}`"
          class="fc-quickstart"
          role="tabpanel"
          :aria-labelledby="`qs-tab-${activeSurface.id}`"
        >
          <div>
            <ol class="fc-steps">
              <li v-for="step in activeSurface.steps" :key="step.title">
                <b>{{ step.title }}</b>
                <span>{{ step.detail }}</span>
              </li>
            </ol>
            <div style="display: flex; flex-wrap: wrap; gap: 10px; margin-top: 8px">
              <a
                class="fc-btn is-primary is-small"
                :href="activeSurface.ctaExternal ? activeSurface.ctaHref : withBase(activeSurface.ctaHref)"
                :target="activeSurface.ctaExternal ? '_blank' : undefined"
                :rel="activeSurface.ctaExternal ? 'noopener noreferrer' : undefined"
              >
                {{ activeSurface.ctaLabel }}
              </a>
              <a class="fc-btn is-small" :href="withBase(activeSurface.secondaryHref)">
                {{ activeSurface.secondaryLabel }}
              </a>
            </div>
          </div>

          <div class="fc-code-card">
            <div class="fc-code-head">
              <span>{{ activeSurface.fileLabel }}</span>
              <button
                type="button"
                class="fc-copy"
                :data-copied="copiedKey === `qs-${activeSurface.id}`"
                @click="copyText(`qs-${activeSurface.id}`, activeSurface.code)"
              >
                {{ copiedKey === `qs-${activeSurface.id}` ? 'Copied' : 'Copy' }}
              </button>
            </div>
            <pre><code><template v-for="(line, li) in activeSurfaceLines" :key="li"><span v-for="(part, pi) in line" :key="pi" :class="part.cls">{{ part.text }}</span>{{ li < activeSurfaceLines.length - 1 ? '\n' : '' }}</template></code></pre>
          </div>
        </div>
      </div>
    </section>

    <!-- 4. How It Works Pipeline + Live Spectral AF Residual Reducer -->
    <section id="how-it-works" class="fc-section">
      <div class="fc-wrap">
        <div class="fc-section-head">
          <h2>How the cytometry pipeline fits together</h2>
          <p>
            Every raw listmode file passes through one explicit, inspectable sequence — and each step
            leaves a canonical fingerprint inside <code>.flowcyto.json</code>.
          </p>
        </div>

        <ol class="fc-pipeline" aria-label="FlowCyto processing pipeline">
          <li v-for="stage in PIPELINE_STAGES" :key="stage.title">
            <b>{{ stage.title }}</b>
            <span>{{ stage.detail }}</span>
          </li>
        </ol>

        <div class="fc-how-box">
          <div class="fc-how-copy">
            <h3>Full-spectrum unmixing &amp; autofluorescence extraction</h3>
            <p>
              Full-spectrum cytometers measure 30–78 emission detectors per cell. When cellular
              autofluorescence (AF) is left out of the reference matrix <code>M</code>, unmodeled
              background bleeds into dim green/yellow fluorophores like FITC and inflates per-event
              RMS residuals.
            </p>
            <p>
              Toggle <strong>Extract AF endmember</strong> or switch between <strong>OLS</strong>,
              <strong>WLS</strong>, and <strong>NNLS</strong> in this <strong>simulated</strong> 48-detector
              browser exhibit to watch residuals collapse in real time.
            </p>
            <p class="fc-fine" style="margin-top: 12px">
              For audited benchmark measurements on the 16-detector Aurora fixture (<strong>−91% to −92%</strong>
              RMS drop; OLS <code>317.4 → 28.5</code>) and real 64×42 / 7×78 panels, see the
              <a class="fc-link" href="#validation">Audited Validation Explorer</a> below or read
              <a class="fc-link" :href="withBase('/workflows/spectral-unmixing')">Spectral Unmixing</a>.
            </p>
          </div>

          <div class="fc-how-demo">
            <CytometryLabs
              mode="spectral"
              :method="spectralMethod"
              :extract-af="spectralExtractAf"
              @spectral-metrics="onSpectralMetrics"
            />
          </div>
        </div>
      </div>
    </section>

    <!-- 5. Interactive Workflow Chooser -->
    <section id="chooser" class="fc-section is-alt">
      <div class="fc-wrap">
        <div class="fc-section-head">
          <h2>Which cytometry workflow do I need?</h2>
          <p>
            Pick your starting instrument or file format to get an ordered checklist, your first
            <code>flowcyto</code> command, and direct chapter links.
          </p>
        </div>

        <div class="fc-chooser" data-testid="workflow-chooser">
          <div class="fc-chooser-options" role="group" aria-label="Starting instrument and goal">
            <button
              v-for="opt in WORKFLOW_OPTIONS"
              :key="opt.id"
              type="button"
              :aria-pressed="activeWorkflowId === opt.id"
              :data-testid="`chooser-opt-${opt.id}`"
              @click="activeWorkflowId = opt.id"
            >
              {{ opt.label }}
            </button>
          </div>

          <div class="fc-chooser-answer">
            <p class="fc-fine">{{ activeWorkflow.instrument }} · {{ activeWorkflow.goal }}</p>
            <h3 style="margin-top: 4px">{{ activeWorkflow.title }}</h3>
            <p>{{ activeWorkflow.summary }}</p>
            <ul style="margin-top: 14px; padding-left: 18px; list-style: disc; font-size: 14.5px">
              <li v-for="step in activeWorkflow.orderedGuides" :key="step" style="margin-top: 5px">
                {{ step }}
              </li>
            </ul>

            <div class="fc-code-card">
              <div class="fc-code-head">
                <span>First command</span>
                <button
                  type="button"
                  class="fc-copy"
                  :data-copied="copiedKey === `wf-${activeWorkflow.id}`"
                  @click="copyText(`wf-${activeWorkflow.id}`, activeWorkflow.firstCommand)"
                >
                  {{ copiedKey === `wf-${activeWorkflow.id}` ? 'Copied' : 'Copy' }}
                </button>
              </div>
              <pre><code><template v-for="(line, li) in activeWorkflowLines" :key="li"><span v-for="(part, pi) in line" :key="pi" :class="part.cls">{{ part.text }}</span>{{ li < activeWorkflowLines.length - 1 ? '\n' : '' }}</template></code></pre>
            </div>

            <div class="fc-chooser-links">
              <a
                v-for="lnk in activeWorkflow.links"
                :key="lnk.href"
                class="fc-link"
                :href="withBase(lnk.href)"
              >
                {{ lnk.label }} →
              </a>
            </div>
          </div>
        </div>
      </div>
    </section>

    <!-- 6. 10 Worked Interactive Vignettes -->
    <section id="vignettes" class="fc-section">
      <div class="fc-wrap">
        <div class="fc-section-head">
          <h2>10 worked cytometry vignettes</h2>
          <p>
            Filter by workflow domain and open any card to inspect step-by-step instructions and
            switch between <strong>Studio</strong>, <strong>CLI</strong>, <strong>Python</strong>,
            <strong>R</strong>, and <strong>MCP</strong> snippets in the side reader.
          </p>
        </div>

        <div class="fc-filter-bar" role="group" aria-label="Filter vignettes by topic">
          <button
            v-for="cat in VIGNETTE_CATEGORIES"
            :key="cat"
            type="button"
            :aria-pressed="activeCategory === cat"
            :data-testid="`vignette-filter-${cat.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`"
            @click="setCategory(cat)"
          >
            {{ cat }}
          </button>
          <output>{{ filteredVignettes.length }} of {{ VIGNETTES.length }} guides</output>
        </div>

        <div ref="vignetteGridEl" class="fc-vignette-grid" data-testid="vignette-grid">
          <article
            v-for="v in filteredVignettes"
            :key="v.id"
            class="fc-vignette"
            :data-vid="v.id"
            :data-testid="`vignette-card-${v.id}`"
          >
            <div class="fc-vignette-art">
              <img
                :src="withBase(v.thumbSrc)"
                :alt="v.thumbAlt"
                loading="lazy"
                decoding="async"
                width="640"
                height="360"
              />
            </div>
            <div class="fc-vignette-body">
              <h3>
                <button type="button" class="fc-vignette-hit" @click="openVignette(v.id)">
                  {{ v.title }}
                </button>
              </h3>
              <p>{{ v.summary }}</p>
              <footer>
                <span>{{ v.modality }}</span>
                <span style="margin-left: auto">{{ v.readTime }}</span>
              </footer>
            </div>
          </article>
        </div>
      </div>
    </section>

    <!-- 7. Transform, Unmixing & PeacoQC Guardrail Lab -->
    <section id="guardrail-lab" class="fc-section is-alt">
      <div class="fc-wrap">
        <div class="fc-section-head">
          <h2>Transform, unmixing &amp; PeacoQC guardrail lab</h2>
          <p>
            Experiment with real cytometry parameters on <strong>simulated</strong> events before
            applying them to a study. Slider tracks mark recommended (green), caution (amber), and
            failure (crimson) zones, and the generated <code>flowcyto</code> commands update live.
          </p>
        </div>

        <div class="fc-presets" style="margin-bottom: 18px" role="group" aria-label="Guardrail presets">
          <button
            v-for="preset in GUARDRAIL_PRESETS"
            :key="preset.id"
            type="button"
            class="fc-btn is-small"
            :data-testid="`guardrail-preset-${preset.id}`"
            @click="applyGuardrailPreset(preset)"
          >
            {{ preset.label }}
          </button>
        </div>

        <div class="fc-sandbox" data-testid="guardrail-sandbox">
          <div class="fc-sandbox-controls">
            <div class="fc-control">
              <label for="gr-logicle-w">Logicle width W (decades)</label>
              <output class="fc-num">{{ guardrailParams.logicleW.toFixed(2) }}</output>
              <input
                id="gr-logicle-w"
                v-model.number="guardrailParams.logicleW"
                class="fc-range"
                type="range"
                min="0"
                max="1.8"
                step="0.02"
                data-zones
                :data-zone="guardrailMetrics?.zones.logicleW ?? 'good'"
                data-testid="slider-logicle-w"
                style="--bad-lo: 8%; --good-lo: 17%; --good-hi: 72%; --bad-hi: 100%"
              />
              <span class="fc-fine">Too narrow piles negatives on the floor; too wide blurs dim positives.</span>
            </div>

            <div class="fc-control">
              <label for="gr-cofactor">Arcsinh cofactor</label>
              <output class="fc-num">{{ Math.round(guardrailParams.cofactor) }}</output>
              <input
                id="gr-cofactor"
                v-model.number="guardrailParams.cofactor"
                class="fc-range"
                type="range"
                min="5"
                max="800"
                step="5"
                data-zones
                :data-zone="guardrailMetrics?.zones.cofactor ?? 'good'"
                data-testid="slider-cofactor"
                style="--bad-lo: 3.5%; --good-lo: 9.5%; --good-hi: 75%; --bad-hi: 100%"
              />
              <span class="fc-fine">Use ~150 for fluorescence; use 5 only for mass cytometry (CyTOF).</span>
            </div>

            <div class="fc-control">
              <span class="fc-control-label">Spectral solver</span>
              <output class="fc-num">{{ guardrailParams.unmixingMethod.toUpperCase() }}</output>
              <div class="fc-segmented has-thumb" role="group" aria-label="Guardrail unmixing solver">
                <span
                  class="seg-thumb glide"
                  aria-hidden="true"
                  :style="{
                    '--seg-w': '33.3333%',
                    '--seg-x': `${UNMIX_METHODS.findIndex((m) => m.id === guardrailParams.unmixingMethod) * 100}%`,
                  }"
                />
                <button
                  v-for="m in UNMIX_METHODS"
                  :key="m.id"
                  type="button"
                  :aria-pressed="guardrailParams.unmixingMethod === m.id"
                  :data-testid="`guardrail-method-${m.id}`"
                  @click="guardrailParams.unmixingMethod = m.id"
                >
                  {{ m.label }}
                </button>
              </div>
              <button
                type="button"
                class="fc-switch"
                role="switch"
                :aria-checked="guardrailParams.extractAf"
                data-testid="guardrail-af-switch"
                style="margin-top: 6px"
                @click="guardrailParams.extractAf = !guardrailParams.extractAf"
              >
                <i aria-hidden="true" />Extract AF endmember
              </button>
            </div>

            <div class="fc-control">
              <label for="gr-mad">PeacoQC MAD cutoff</label>
              <output class="fc-num">{{ guardrailParams.qcMadCutoff.toFixed(1) }} MAD</output>
              <input
                id="gr-mad"
                v-model.number="guardrailParams.qcMadCutoff"
                class="fc-range"
                type="range"
                min="1"
                max="18"
                step="0.5"
                data-zones
                :data-zone="guardrailMetrics?.zones.qcMadCutoff ?? 'good'"
                data-testid="slider-qc-mad"
                style="--bad-lo: 12%; --good-lo: 21%; --good-hi: 47%; --bad-hi: 76%"
              />
              <span class="fc-fine">Flags flow-rate bursts and clogs along Time bins.</span>
            </div>

            <div class="fc-control">
              <label for="gr-good">QC min good fraction</label>
              <output class="fc-num">{{ Math.round(guardrailParams.minGoodFraction * 100) }}%</output>
              <input
                id="gr-good"
                v-model.number="guardrailParams.minGoodFraction"
                class="fc-range"
                type="range"
                min="0.5"
                max="0.99"
                step="0.01"
                :aria-valuetext="`${Math.round(guardrailParams.minGoodFraction * 100)}%`"
                data-zones
                :data-zone="guardrailMetrics?.zones.minGoodFraction ?? 'good'"
                data-testid="slider-min-good"
                style="--bad-lo: 20%; --good-lo: 51%; --good-hi: 92%; --bad-hi: 100%"
              />
              <span class="fc-fine"><code>flowcyto qc</code> exits with code 3 when a tube falls below this line.</span>
            </div>

            <div class="fc-control">
              <label for="gr-fmo">FMO leakage limit (α)</label>
              <output class="fc-num">{{ (guardrailParams.fmoAlpha * 100).toFixed(1) }}%</output>
              <input
                id="gr-fmo"
                v-model.number="guardrailParams.fmoAlpha"
                class="fc-range"
                type="range"
                min="0.002"
                max="0.1"
                step="0.002"
                :aria-valuetext="`${(guardrailParams.fmoAlpha * 100).toFixed(1)}%`"
                data-zones
                :data-zone="guardrailMetrics?.zones.fmoAlpha ?? 'good'"
                data-testid="slider-fmo-alpha"
                style="--bad-lo: 0%; --good-lo: 0%; --good-hi: 10%; --bad-hi: 50%"
              />
              <span class="fc-fine">Default <= 1.0% FMO events above the positivity cutoff.</span>
            </div>
          </div>

          <CytometryLabs
            mode="guardrails"
            :params="guardrailParams"
            @guardrail-metrics="onGuardrailMetrics"
          />

          <div class="fc-sandbox-code fc-code-card" data-testid="guardrail-cli-card">
            <div class="fc-code-head">
              <span>Live CLI commands synced to your slider settings</span>
              <button
                type="button"
                class="fc-copy"
                :data-copied="copiedKey === 'guardrail-cli'"
                @click="copyText('guardrail-cli', guardrailCommandRaw)"
              >
                {{ copiedKey === 'guardrail-cli' ? 'Copied' : 'Copy' }}
              </button>
            </div>
            <pre><code><template v-for="(line, idx) in guardrailCommandLines" :key="`${line.key}-${washedLineKeys[line.key]}`"><span :class="washedLineKeys[line.key] > 0 ? 'diff-wash' : ''"><span v-for="(part, pi) in tokenizeLine(line.text)" :key="pi" :class="part.cls">{{ part.text }}</span></span>{{ idx < guardrailCommandLines.length - 1 ? '\n' : '' }}</template></code></pre>
          </div>
        </div>
      </div>
    </section>

    <!-- 8. Audited Validation Explorer + Dark/Light Studio Curtain -->
    <section id="validation" class="fc-section">
      <div class="fc-wrap">
        <div class="fc-section-head">
          <h2>Audited validation &amp; Studio inspection</h2>
          <p>
            Unlike the simulated interactive exhibits above, every number below comes directly from
            FlowCyto’s audited test suites (<code>paper/data/phase2_post_fix.json</code> and the
            10-sample PBMC round-trip benchmark).
          </p>
        </div>

        <div class="fc-validation">
          <div>
            <ul class="fc-proof-list" data-testid="validation-proof-list">
              <li v-for="proof in VALIDATION_PROOFS" :key="proof.id">
                <button
                  type="button"
                  class="fc-proof-row"
                  :aria-expanded="openProofId === proof.id"
                  :data-testid="`proof-row-${proof.id}`"
                  @click="toggleProof(proof.id)"
                >
                  <b>{{ proof.title }}</b>
                  <strong>{{ proof.headline }}</strong>
                  <span>{{ proof.scope }}</span>
                </button>
                <div v-if="openProofId === proof.id" class="fc-proof-detail">
                  <p>{{ proof.detail }}</p>
                  <p class="fc-fine" style="margin-top: 6px">Source: <code>{{ proof.source }}</code></p>
                </div>
              </li>
            </ul>
            <p class="fc-fine" style="margin-top: 14px">
              Run the local validation benchmark yourself with
              <code>node scripts/run-validation-benchmark.mjs</code>, or read the full
              <a class="fc-link" :href="withBase('/ai/reproducibility')">5-check FlowJo parity protocol →</a>
            </p>
          </div>

          <div style="display: grid; gap: 22px">
            <div>
              <button
                type="button"
                class="fc-proof-figure"
                data-testid="open-validation-lightbox"
                aria-label="Enlarge FlowCyto validation benchmark figure"
                @click="openValidationLightbox"
              >
                <img
                  :src="withBase('/media/validation-benchmark.png')"
                  alt="FlowCyto numerical validation benchmark: FlowJo .wsp and Gating-ML 2.0 event parity, Logicle precision, and spectral unmixing residual reduction"
                  loading="lazy"
                  decoding="async"
                />
              </button>
              <p class="fc-fine" style="margin-top: 8px">
                Click figure to inspect full size. Note: this figure predates the HEAD WLS baseline
                refresh (current HEAD achieves <strong>−91% to −92%</strong> RMS reduction; OLS
                <code>317.4 → 28.5</code>; WLS without AF <code>362</code>).
              </p>
            </div>

            <CytometryLabs
              mode="curtain"
              dark-src="/media/screenshot-dark.png"
              light-src="/media/screenshot-light.png"
              :start="52"
              @open-lightbox="openLightbox"
            />
          </div>
        </div>
      </div>
    </section>

    <!-- 9. Honest "When to Use Something Else" + Migration Comparison -->
    <section id="tradeoffs" class="fc-section is-alt">
      <div class="fc-wrap">
        <div class="fc-section-head">
          <h2>When to use something else — honest boundaries</h2>
          <p>
            Good scientific software names its own limits up front. Check these caveats before
            switching an active study, and compare how FlowCyto fits beside existing cytometry tools.
          </p>
        </div>

        <div class="fc-table-wrap">
          <table class="fc-table is-stack" data-testid="when-else-table">
            <thead>
              <tr>
                <th>Situation</th>
                <th>FlowCyto boundary / caveat</th>
                <th>What to do instead</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in WHEN_ELSE_ROWS" :key="row.situation">
                <td>{{ row.situation }}</td>
                <td data-label="Caveat">{{ row.caveat }}</td>
                <td data-label="Recommended path">{{ row.alternative }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="fc-section-head" style="margin-top: 48px">
          <h2>Migrating from FlowJo, Cytobank, OMIQ, or flowCore</h2>
          <p>
            Keep what already works in your lab and bridge cleanly via standard FCS 2.0–3.2,
            FlowJo <code>.wsp</code>, Gating-ML 2.0, and Python/R handoffs.
          </p>
        </div>

        <div class="fc-table-wrap">
          <table class="fc-table is-stack" data-testid="migration-table">
            <thead>
              <tr>
                <th>Current tool</th>
                <th>Where it shines</th>
                <th>FlowCyto interop path</th>
                <th>What to verify</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in MIGRATION_ROWS" :key="row.tool">
                <td>{{ row.tool }}</td>
                <td data-label="Strengths">{{ row.strengths }}</td>
                <td data-label="Interop path">{{ row.flowcytoPath }}</td>
                <td data-label="Watch out">{{ row.watchOut }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>

    <!-- 10. Searchable Reference Catalog + Full Chapter Directory -->
    <section id="reference" class="fc-section">
      <div class="fc-wrap">
        <div class="fc-section-head">
          <h2>Reference catalog &amp; guidebook chapters</h2>
          <p>
            Every <code>flowcyto</code> CLI command, all 29 local MCP tools, supported input/export
            formats, and Studio keyboard shortcuts — filterable live.
          </p>
        </div>

        <div
          class="fc-segmented is-scroll"
          role="tablist"
          aria-label="Reference categories"
          data-testid="reference-tabs"
          style="margin-bottom: 16px"
          @keydown="
            onTablistKey(
              $event,
              REF_TABS.map((t) => t.id),
              activeRefTab,
              (id) => (activeRefTab = id),
            )
          "
        >
          <button
            v-for="tab in REF_TABS"
            :id="`ref-tab-${tab.id}`"
            :key="tab.id"
            type="button"
            role="tab"
            :tabindex="activeRefTab === tab.id ? 0 : -1"
            :aria-selected="activeRefTab === tab.id"
            :aria-controls="`ref-panel-${tab.id}`"
            :data-testid="`ref-tab-${tab.id}`"
            @click="activeRefTab = tab.id"
          >
            {{ tab.label }}
          </button>
        </div>

        <div
          :id="`ref-panel-${activeRefTab}`"
          role="tabpanel"
          :aria-labelledby="`ref-tab-${activeRefTab}`"
        >
        <div class="fc-search">
          <input
            v-model="refQuery"
            class="fc-input"
            type="search"
            placeholder="Filter commands, MCP tools, formats, or shortcuts..."
            aria-label="Filter reference catalog"
            data-testid="reference-search"
          />
          <output class="fc-num">{{ filteredRefItems.length }} shown</output>
        </div>

        <div v-if="filteredRefItems.length" class="fc-ref-list" data-testid="reference-list">
          <article v-for="item in filteredRefItems" :key="item.id" class="fc-ref-item">
            <code>
              <template v-for="(run, idx) in splitHighlight(item.key, refQuery)" :key="idx">
                <mark v-if="run.mark">{{ run.text }}</mark>
                <template v-else>{{ run.text }}</template>
              </template>
            </code>
            <span class="fc-fine">{{ item.badge }}</span>
            <p>
              <template v-for="(run, idx) in splitHighlight(item.description, refQuery)" :key="idx">
                <mark v-if="run.mark">{{ run.text }}</mark>
                <template v-else>{{ run.text }}</template>
              </template>
            </p>
          </article>
        </div>
        <p v-else class="fc-empty">No reference entries match “{{ refQuery }}”.</p>
        </div>

        <div class="fc-section-head" style="margin-top: 56px">
          <h2>All guidebook chapters</h2>
          <p>Jump directly to any deep-dive page in the VitePress documentation.</p>
        </div>

        <div class="fc-ref-list" data-testid="chapter-directory">
          <article v-for="ch in CHAPTER_LINKS" :key="ch.href" class="fc-ref-item">
            <a class="fc-link" :href="withBase(ch.href)">{{ ch.title }}</a>
            <span class="fc-fine">{{ ch.section }}</span>
            <p>{{ ch.summary }}</p>
          </article>
        </div>
      </div>
    </section>
    </div>

    <!-- Slide-over Vignette Reader Drawer -->
    <div
      class="fc-reader-backdrop"
      :data-open="drawerOpen ? 'true' : 'false'"
      data-testid="reader-backdrop"
      @click="closeDrawer"
    />
    <aside
      ref="drawerShellEl"
      class="fc-reader-shell"
      role="dialog"
      aria-modal="true"
      :aria-label="activeVignette.title"
      :data-open="drawerOpen ? 'true' : 'false'"
      :inert="!drawerOpen || undefined"
      data-testid="reader-drawer"
      @keydown.tab="onDrawerTab"
    >
      <div class="fc-reader-bar">
        <h2>{{ activeVignette.title }}</h2>
        <button
          type="button"
          class="fc-icon-btn"
          :disabled="activeVignetteIndex === 0"
          aria-label="Previous vignette"
          @click="stepVignette(-1)"
        >
          ←
        </button>
        <button
          type="button"
          class="fc-icon-btn"
          :disabled="activeVignetteIndex === VIGNETTES.length - 1"
          aria-label="Next vignette"
          @click="stepVignette(1)"
        >
          →
        </button>
        <button
          ref="drawerCloseBtn"
          type="button"
          class="fc-icon-btn"
          aria-label="Close reader drawer"
          data-testid="reader-close"
          @click="closeDrawer"
        >
          ✕
        </button>
      </div>

      <div class="fc-reader-body">
        <p class="fc-fine">
          {{ activeVignette.category }} · {{ activeVignette.modality }} · {{ activeVignette.readTime }}
        </p>
        <p>{{ activeVignette.summary }}</p>

        <figure style="margin: 0">
          <img
            :src="withBase(activeVignette.thumbSrc)"
            :alt="activeVignette.thumbAlt"
            width="720"
            height="405"
          />
        </figure>

        <h3>Workflow steps</h3>
        <ul>
          <li v-for="step in activeVignette.steps" :key="step">{{ step }}</li>
        </ul>

        <h3>Watch out</h3>
        <p>{{ activeVignette.pitfall }}</p>

        <h3>Run it on your preferred surface</h3>
        <div
          class="fc-segmented has-thumb"
          role="tablist"
          aria-label="Vignette code surface"
          data-testid="reader-surface-tabs"
          @keydown="
            onTablistKey(
              $event,
              SURFACE_TABS.map((t) => t.id),
              activeDrawerSurface,
              (id) => (activeDrawerSurface = id),
            )
          "
        >
          <span
            class="seg-thumb glide"
            aria-hidden="true"
            :style="{ '--seg-w': '20%', '--seg-x': `${activeDrawerSurfaceIdx * 100}%` }"
          />
          <button
            v-for="tab in SURFACE_TABS"
            :id="`reader-tab-${tab.id}`"
            :key="tab.id"
            type="button"
            role="tab"
            :tabindex="activeDrawerSurface === tab.id ? 0 : -1"
            :aria-selected="activeDrawerSurface === tab.id"
            :aria-controls="`reader-panel-${tab.id}`"
            :data-testid="`reader-surface-${tab.id}`"
            @click="activeDrawerSurface = tab.id"
          >
            {{ tab.label }}
          </button>
        </div>

        <div
          :id="`reader-panel-${activeDrawerSurface}`"
          class="fc-code-card"
          role="tabpanel"
          :aria-labelledby="`reader-tab-${activeDrawerSurface}`"
        >
          <div class="fc-code-head">
            <span>{{ activeDrawerSnippet.label }}</span>
            <button
              type="button"
              class="fc-copy"
              :data-copied="copiedKey === `drawer-${activeVignette.id}-${activeDrawerSurface}`"
              @click="
                copyText(
                  `drawer-${activeVignette.id}-${activeDrawerSurface}`,
                  activeDrawerSnippet.code,
                )
              "
            >
              {{ copiedKey === `drawer-${activeVignette.id}-${activeDrawerSurface}` ? 'Copied' : 'Copy' }}
            </button>
          </div>
          <pre><code><template v-for="(line, li) in activeDrawerLines" :key="li"><span v-for="(part, pi) in line" :key="pi" :class="part.cls">{{ part.text }}</span>{{ li < activeDrawerLines.length - 1 ? '\n' : '' }}</template></code></pre>
        </div>

        <div style="display: flex; flex-wrap: wrap; gap: 12px; align-items: center; margin-top: 22px">
          <a class="fc-btn is-primary is-small" :href="withBase(activeVignette.deepLink)">
            {{ activeVignette.deepLinkLabel }} →
          </a>
          <button type="button" class="fc-btn is-small" @click="closeDrawer">Back to Handbook</button>
        </div>
      </div>
    </aside>

    <!-- Proof & Screenshot Lightbox Modal -->
    <dialog
      ref="lightboxDialog"
      class="fc-proof-dialog"
      aria-labelledby="fc-proof-title"
      data-testid="proof-dialog"
      @click="(e) => { if (e.target === lightboxDialog) closeLightbox(); }"
    >
      <header>
        <span id="fc-proof-title">{{ lightboxContent.title }}</span>
        <button type="button" class="fc-icon-btn" aria-label="Close modal" @click="closeLightbox">✕</button>
      </header>
      <img v-if="lightboxContent.src" :src="lightboxContent.src" :alt="lightboxContent.alt" />
      <p>{{ lightboxContent.caption }}</p>
    </dialog>

    <!-- Cmd/Ctrl+K Spotlight Search Modal -->
    <dialog
      ref="spotlightDialog"
      class="fc-spotlight"
      aria-label="Search FlowCyto Handbook"
      data-testid="spotlight-dialog"
      @click="(e) => { if (e.target === spotlightDialog) closeSpotlight(); }"
    >
      <input
        ref="spotlightInput"
        v-model="spotlightQuery"
        type="search"
        role="combobox"
        aria-expanded="true"
        aria-controls="fc-spotlight-list"
        :aria-activedescendant="
          spotlightResults[spotlightCursor]
            ? `fc-spot-opt-${spotlightResults[spotlightCursor].id}`
            : undefined
        "
        placeholder="Jump to workflow, vignette, CLI command, MCP tool, or chapter..."
        aria-label="Search FlowCyto Handbook"
        data-testid="spotlight-input"
        @keydown="onSpotlightKey"
      />
      <ul
        v-if="spotlightResults.length"
        id="fc-spotlight-list"
        role="listbox"
        aria-label="Search results"
        data-testid="spotlight-results"
      >
        <li
          v-for="(entry, idx) in spotlightResults"
          :id="`fc-spot-opt-${entry.id}`"
          :key="entry.id"
          role="option"
          :aria-selected="idx === spotlightCursor"
          @mouseenter="spotlightCursor = idx"
          @click="runSpotlightItem(entry)"
        >
          <div>
            <template v-for="(run, rIdx) in splitHighlight(entry.title, spotlightQuery)" :key="rIdx">
              <mark v-if="run.mark">{{ run.text }}</mark>
              <template v-else>{{ run.text }}</template>
            </template>
          </div>
          <span>{{ entry.group }}</span>
        </li>
      </ul>
      <p v-else role="status" class="fc-spotlight-empty" data-testid="spotlight-results">
        No matches for “{{ spotlightQuery }}”.
      </p>
      <footer>
        <span><kbd class="fc-kbd">↑</kbd> <kbd class="fc-kbd">↓</kbd> navigate</span>
        <span><kbd class="fc-kbd">↵</kbd> open</span>
        <span><kbd class="fc-kbd">Esc</kbd> close</span>
      </footer>
    </dialog>

    <!-- 1-Page Printable Bench Cheat Sheet -->
    <section class="fc-print-sheet">
      <header>
        <h1>FlowCyto Bench Cheat Sheet</h1>
        <p>MIT Open Source · Local-First Cytometry (Desktop · Web · CLI · 29 MCP Tools) · RUO</p>
      </header>
      <div class="fc-print-cols">
        <section>
          <h2>Core CLI Commands</h2>
          <pre>flowcyto inspect sample.fcs --ascii --x FSC-A --y SSC-A
flowcyto qc *.fcs --min-good 0.85 --json        # exit 3 on fail
flowcyto compensate s.fcs --controls ./refs --out s_comp.fcs
flowcyto unmix a.fcs --controls ./refs --method ols --autofluorescence
flowcyto gate s_comp.fcs --propose --fmo fmo.fcs --workspace ws.json
flowcyto verify *.fcs --workspace ws.json --repeats 3 --json  # exit 4
flowcyto migrate legacy.wsp --out study.flowcyto.json
flowcyto stats *.fcs --workspace ws.json --format prism > out.pzfx</pre>
        </section>
        <section>
          <h2>Recommended Parameter Defaults</h2>
          <table>
            <thead>
              <tr><th>Setting</th><th>Default</th><th>Watch out</th></tr>
            </thead>
            <tbody>
              <tr><td>Fluorescence axis</td><td>Logicle W = 0.50</td><td>&lt; 0.15 piles negatives on floor</td></tr>
              <tr><td>CyTOF axis</td><td>Arcsinh / 5</td><td>Use ~150 for fluorescence, 5 for CyTOF</td></tr>
              <tr><td>Spectral solver</td><td>OLS + AF</td><td>NNLS clamps negatives to 0</td></tr>
              <tr><td>PeacoQC cutoff</td><td>6.0 MAD / ≥85%</td><td>Exit code 3 in CI pipelines</td></tr>
              <tr><td>FMO audit</td><td>≤ 1.0% leakage</td><td>Required on dim/spreading channels</td></tr>
            </tbody>
          </table>
        </section>
        <section>
          <h2>Studio Shortcuts</h2>
          <table>
            <tbody>
              <tr><th scope="row">V / P / R / E / Q / G</th><td>Select, Poly, Rect, Ellipse, Quad, Range</td></tr>
              <tr><th scope="row">X / Space / [ ]</th><td>Swap axes / Peek parent / Prev-Next sample</td></tr>
              <tr><th scope="row">⌘Z / ⌘S / ⌘O / ⌘K</th><td>Undo / Save / Open / Command Palette</td></tr>
              <tr><th scope="row">Arrows (+ Shift)</th><td>Nudge gate 0.2% (2% with Shift)</td></tr>
            </tbody>
          </table>
        </section>
        <section>
          <h2>Audited Benchmarks &amp; FlowJo 5-Check Protocol</h2>
          <ul>
            <li>FCS 3.2 mixed-type: 440/440 channels exact (TS &amp; Rust).</li>
            <li>Gating-ML 2.0: 80/80 masks exact (F1 1.0, 4/4 XSD).</li>
            <li>FlowJo .wsp: 190/190 PBMC round-trip; 8-color ICS median F1 1.0; CytoTrol v9 median F1 0.9964.</li>
            <li>Spectral + AF: −91% to −92% RMS (OLS 317.4 → 28.5); BD S8 7×78 parsed as SpectralUnmixingModel (κ 4.68).</li>
            <li>Always check 3–5 samples on migration; audit Logicle W, Comp- prefixes, and Time gates.</li>
          </ul>
        </section>
      </div>
      <footer>
        FlowCyto (MIT License) · Research Use Only (RUO). Raw .fcs files stay 100% local on your machine.
      </footer>
    </section>
  </main>
</template>
