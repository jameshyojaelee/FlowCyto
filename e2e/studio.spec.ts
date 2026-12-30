import fs from 'node:fs';
import { extractZipArchive, parseFcs } from '@flowcyto/cyto-core';
import { generatePbmcStarterBundle } from '@flowcyto/cyto-data';
import { test as base, expect, type Locator, type Page } from '@playwright/test';

const test = base.extend({
  page: async ({ page, baseURL }, use) => {
    const errors: string[] = [];
    page.context().on('page', (window) => window.on('pageerror', (error) => errors.push(error.message)));
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
    // The desktop bridge is optional. Never connect to a developer's live session.
    await page.context().routeWebSocket('ws://127.0.0.1:47831/**', (socket) => socket.close());
    await page.context().route(/^https?:\/\//, (route) => {
      const url = route.request().url();
      if (new URL(url).origin === baseURL) return route.continue();
      errors.push('External request ' + url);
      return route.abort();
    });
    await page.goto('/');
    await expect(page.getByTestId('gate-count')).toHaveText('1,061');
    await use(page);
    expect(errors).toEqual([]);
  },
});

async function choose(page: Page, fixture: string) {
  const switcher = page.getByTestId('fixture-switcher');
  await switcher.selectOption(fixture);
  await expect(switcher).toHaveValue(fixture);
  await expect(page.getByLabel('Computing', { exact: true })).toBeHidden();
}

async function expectPainted(plots: Locator, count: number) {
  await expect(plots).toHaveCount(count);
  // Inspect the raster itself. Empty canvases with SVG axes still look "visible" to Playwright.
  await expect
    .poll(() =>
      plots.evaluateAll((canvases: HTMLCanvasElement[]) =>
        canvases.every((canvas) => {
          const { width, height } = canvas;
          const pixels = canvas.getContext('2d')!.getImageData(0, 0, width, height).data;
          const colors = new Set<number>();
          let painted = 0;
          for (let i = 0; i < pixels.length; i += 4) {
            if (!pixels[i + 3]) continue;
            painted++;
            colors.add((pixels[i] << 16) | (pixels[i + 1] << 8) | pixels[i + 2]);
          }
          return width >= 256 && height >= 256 && painted > 500 && colors.size >= 8;
        }),
      ),
    )
    .toBe(true);
}

for (const [width, height] of [
  [1280, 800],
  [1920, 1080],
]) {
  test.describe(`PBMC canvas at ${width} × ${height}`, () => {
    test.use({ viewport: { width, height } });
    test('renders five density plots with reachable controls and no horizontal overflow', async ({
      page,
    }) => {
      const id = (key: string) => page.getByTestId(key);
      await expect(id('fixture-switcher')).toHaveValue('pbmc');
      await expect(id('fixture-switcher').locator('option:checked')).toHaveText(/10-Color PBMC/);
      await expect(id('sample-0')).toContainText('12,000');
      await expect(id('plot-type')).toHaveValue('density');
      await expectPainted(page.locator('main canvas'), 5);
      const overflow = await page
        .locator('html, body, .app, header, aside, main, footer, .workspace, .plots, .ribbon')
        .evaluateAll((nodes) =>
          nodes.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.outerHTML.split('>')[0]),
        );
      expect(overflow).toEqual([]);
      if (width === 1280) {
        // Verify <aside>, .workspace-head, and .samples > .row do not overflow under wider Linux fonts
        const styleHandle = await page.addStyleTag({
          content: 'aside, aside * { font-family: "DejaVu Sans", "Arial", sans-serif !important; }',
        });
        const linuxSidebarOverflow = await page
          .locator('aside, .workspace-head, .wsActionRow, .samples > .row')
          .evaluateAll((nodes) =>
            nodes
              .filter((el) => el.scrollWidth > el.clientWidth)
              .map((el) => ({
                tag: el.outerHTML.split('>')[0],
                scrollWidth: el.scrollWidth,
                clientWidth: el.clientWidth,
              })),
          );
        expect(linuxSidebarOverflow).toEqual([]);
        await styleHandle.evaluate((el) => el.remove());
      }
      for (const key of [
        'fixture-switcher',
        'tab-highdim',
        'theme-toggle',
        'ai-propose-gates',
        'grid-toggle',
        'tool-quadrant',
        'exclude-qc',
        'repl-toggle',
      ]) {
        await expect(id(key)).toBeInViewport({ ratio: 1 });
        await id(key).click({ trial: true });
      }
      await id('grid-toggle').click();
      await expect(id('mini-plot')).toHaveCount(6);
      await id('grid-toggle').click();
      await expect(id('mini-plot')).toHaveCount(4);
    });
  });
}

test('updates CD4 Memory during a quadrant drag and restores it with Undo', async ({ page }) => {
  const count = page.getByTestId('gate-count');
  const before = await count.innerText();
  const handle = page.getByTestId('primary-plot').getByTestId('gate-handle');
  await handle.hover();
  const rect = (await handle.boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(rect.x + 110, rect.y - 145, { steps: 12 });
  await expect(count).not.toHaveText(before);
  await page.mouse.up();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(count).toHaveText(before);
  await expect(page.getByRole('button', { name: 'Redo' })).toBeEnabled();
});

test('reviews AI proposals and excludes the flagged PeacoQC bins', async ({ page }) => {
  await page.getByTestId('ai-propose-gates').click();
  const modal = page.getByTestId('proposal-modal');
  await expect(modal).toContainText('CCR7 FMO');
  await expect(modal.getByTestId('accept-proposals')).toHaveText('Apply 14 proposals');
  await page.keyboard.press('Escape');
  await expect(modal).toBeHidden();
  await expect(page.locator('.bars .flagged')).toHaveCount(5);
  const all = page.getByRole('button', { name: /All Events.*\d/ });
  await page.getByTestId('exclude-qc').check();
  await expect(all).toContainText('10,500');
  await page.getByTestId('exclude-qc').uncheck();
  await expect(all).toContainText('12,000');
});

test('recomputes Aurora signatures with both solvers and toggles autofluorescence', async ({ page }) => {
  await choose(page, 'spectral');
  await page.getByTestId('tab-compensation').click();
  await expect(page.locator('.matrix tbody tr')).toHaveCount(16);
  const af = page.getByTestId('af-toggle');
  const column = page.getByRole('columnheader', { name: 'AF', exact: true });
  await expect(column).toBeVisible();
  // The worker commits the controlled checkbox and matrix together after recomputation.
  await af.click();
  await expect(af).not.toBeChecked();
  await expect(column).toHaveCount(0);
  for (const method of ['wls', 'nnls', 'ols']) {
    await page.getByTestId('solver-' + method).click();
    await expect(page.getByTestId('repl-drawer')).toContainText(method.toUpperCase() + ' unmixed');
  }
  await af.click();
  await expect(af).toBeChecked();
  await expect(column).toBeVisible();
});

test('switches to Helios, cell cycle and proliferation, then multiplex beads', async ({ page }) => {
  await choose(page, 'cytof');
  await expect(page.getByTestId('transform-select')).toHaveValue('arcsinh');
  await expect(page.getByTestId('repl-drawer')).toContainText('Arcsinh · cofactor 5');
  await choose(page, 'cycle');
  await page.getByTestId('tab-stats').click();
  await expect(page.getByTestId('stats-table')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Cell-Cycle DNA Fit' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'CFSE Proliferation Generations' })).toBeVisible();
  await choose(page, 'beads');
  await expect(page.getByRole('heading', { name: 'Multiplex Cytokine Bead Assay' })).toBeVisible();
  await expect(page.getByRole('table').filter({ hasText: 'Analyte' }).locator('tbody tr')).toHaveCount(6);
});

test('computes UMAP and FlowSOM with linked cluster and marker selection', async ({ page }) => {
  await page.getByTestId('tab-highdim').click();
  await page.getByRole('button', { name: 'UMAP' }).click();
  await page.getByTestId('run-dimred').click();
  await expect(page.getByRole('heading', { name: /UMAP 1 × 2 · 1,061 events/ })).toBeVisible({
    timeout: 15000,
  });
  await expect(page.getByRole('heading', { name: /FlowSOM · Cluster × marker/ })).toBeVisible();
  await expectPainted(page.locator('main canvas'), 1);
  await page.locator('.heatmap tbody tr').nth(1).locator('th button').click();
  await expect(page.getByLabel('Color by')).toHaveValue('');
  await expect(page.getByText(/Cluster C2 · .* sampled events/)).toBeVisible();
  await page.locator('.heatmap tbody tr').nth(1).locator('td button').first().click();
  await expect(page.getByLabel('Color by')).not.toHaveValue('');
  await expect(page.getByTestId('marker-colorbar')).toBeVisible();
  await expect(page.getByTestId('promote-cluster')).toBeEnabled();
});

test('runs Bio/Cyto commands and opens the migration wizard via Cmd+K', async ({ page }) => {
  await page.getByTestId('repl-toggle').click();
  const input = page.getByTestId('repl-input');
  for (const [cmd, result] of [
    ['qc', 'Clean events 10500'],
    ['stats', 'Stats (15)'],
  ]) {
    await input.fill(cmd);
    await input.press('Enter');
    await expect(page.locator('.answer strong')).toHaveText(cmd);
    await expect(page.locator('.answer')).toContainText(result);
  }
  await page.getByTestId('repl-toggle').click();
  await page.keyboard.press('Meta+k');
  const search = page.getByTestId('command-palette').getByRole('searchbox');
  await search.fill('Migrate');
  await search.press('Enter');
  await expect(page.getByTestId('migration-modal')).toBeVisible();
  await expect(page.getByTestId('file-input')).toHaveAttribute('accept', /\.wsp/);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('migration-modal')).toBeHidden();
});

test('switches themes and exports the four-panel Light Print layout', async ({ page }) => {
  const app = page.locator('.app');
  await expect(app).toHaveAttribute('data-theme', 'light');
  await expect(page.getByTestId('ai-propose-gates')).toHaveText('Auto-Gate');
  await page.getByTestId('theme-toggle').click();
  await expect(app).toHaveAttribute('data-theme', 'dark');
  await page.getByTestId('theme-toggle').click();
  await expect(app).toHaveAttribute('data-theme', 'light');
  await page.getByTestId('tab-layout').click();
  await expect(page.getByRole('main').getByRole('img')).toHaveCount(4);
  await page.getByLabel(/Overlay other sample/).check();
  for (const format of ['svg', 'pdf']) {
    const download = page.waitForEvent('download');
    await page.getByTestId('export-' + format).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe('figure.' + format);
    expect(await file.failure()).toBeNull();
  }
  await page.getByTestId('theme-toggle').click();
  await expect(app).toHaveAttribute('data-theme', 'dark');
  await page.getByTestId('tab-canvas').click();
  await expect(page.getByTestId('primary-plot')).toBeVisible();
});

async function pop(page: Page, target: string, double = false) {
  const trigger = page.getByTestId(target);
  const [child] = await Promise.all([
    page.waitForEvent('popup'),
    double ? trigger.dblclick() : trigger.click(),
  ]);
  await expect(
    child.getByTestId(target === 'popout-strategy' ? 'popout-strategy-window' : 'popout-graph-window'),
  ).toBeVisible();
  return child;
}

test('synchronizes live quadrant edits, undo, axes, QC and theme in both directions', async ({ page }) => {
  const count = page.getByTestId('gate-count');
  const plot = await pop(page, 'popout-primary');
  await expect(plot).toHaveURL(/view=popout&mode=plot&sample=0.*gate=ai_cd4_cm/);
  await expect(plot.getByTestId('gate-count')).toHaveText('1,061');
  await expectPainted(plot.locator('canvas'), 1);
  await plot.setViewportSize({ width: 520, height: 440 });
  await expect(plot.getByTestId('primary-plot')).toBeInViewport({ ratio: 1 });
  await plot.getByTestId('scale-x').click();
  for (const key of ['transform-select', 'lut-select', 'plot-type']) {
    expect(await plot.getByTestId(key).evaluate((el) => el.clientWidth)).toBeGreaterThan(60);
  }
  await plot.getByTestId('scale-x').click();
  await plot.setViewportSize({ width: 840, height: 700 });
  const handle = plot.getByTestId('gate-handle');
  await handle.hover();
  const rect = (await handle.boundingBox())!;
  await plot.mouse.down();
  await plot.mouse.move(rect.x + 112, rect.y - 110, { steps: 8 });
  await expect(count).not.toHaveText('1,061');
  await expect
    .poll(async () => (await plot.getByTestId('gate-count').innerText()) === (await count.innerText()))
    .toBe(true);
  await plot.mouse.up();
  await plot.getByRole('button', { name: 'Undo' }).click();
  await expect(count).toHaveText('1,061');
  const mainHandle = page.getByTestId('gate-handle');
  await mainHandle.hover();
  const mainRect = (await mainHandle.boundingBox())!;
  await page.mouse.down();
  await page.mouse.move(mainRect.x - 120, mainRect.y - 135, { steps: 8 });
  await expect(plot.getByTestId('gate-count')).not.toHaveText('1,061');
  await page.mouse.up();
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(plot.getByTestId('gate-count')).toHaveText('1,061');
  await page.getByTestId('theme-toggle').click();
  await expect(plot.locator('.app')).toHaveAttribute('data-theme', 'dark');
  await plot.getByTestId('exclude-qc').check();
  await expect(page.getByTestId('exclude-qc')).toBeChecked();
  await page.getByTestId('plot-type').selectOption('contour');
  await expect(plot.getByTestId('plot-type')).toHaveValue('contour');
  await plot.getByTestId('comp-toggle').click();
  await expect(page.getByTestId('comp-toggle')).not.toBeChecked();
  await expect(page.getByTestId('repl-drawer')).toContainText('Raw events');
  await page.getByTestId('comp-toggle').click();
  await expect(plot.getByTestId('comp-toggle')).toBeChecked();
  await choose(page, 'cytof');
  await expect(plot.getByTestId('transform-select')).toHaveValue('arcsinh');
});

test('opens the full gating strategy, focuses a panel and cascades a child graph', async ({ page }) => {
  await page.getByTestId('theme-toggle').click();
  await page.getByTestId('exclude-qc').check();
  const strategy = await pop(page, 'popout-strategy');
  await expect(strategy.locator('.app')).toHaveAttribute('data-theme', 'dark');
  await expect(strategy.getByTestId('exclude-qc')).toBeChecked();
  await expect(strategy.getByTestId('mini-plot')).toHaveCount(14);
  const cells = strategy.getByRole('button', { name: 'Focus Cells', exact: true });
  await cells.click();
  await expect(cells).toHaveAttribute('aria-pressed', 'true');
  const graph = await pop(strategy, 'popout-mini-0');
  await expect(graph.getByLabel('Population', { exact: true })).toHaveValue('ai_cells');
  const child = await pop(graph, 'popout-child');
  await expect(child.getByLabel('Population', { exact: true })).toHaveValue('ai_singlets');
  await child.getByTestId('theme-toggle').click();
  for (const w of [graph, strategy, page])
    await expect(w.locator('.app')).toHaveAttribute('data-theme', 'light');
});

test('hydrates custom gates and propagates deletes and Auto-Gate from a tree pop-out', async ({ page }) => {
  const sample = await pop(page, 'sample-1', true);
  await expect(sample.getByLabel('Sample', { exact: true })).toHaveValue('1');
  await expect(sample.getByTestId('gate-count')).toHaveText('12,000');
  await sample.close();
  await page.getByTestId('sample-0').click();
  await page.getByTestId('tool-rectangle').click();
  const area = (await page.locator('.primaryPlot .gateOverlay').boundingBox())!;
  await page.mouse.move(area.x + 5, area.y + 30);
  await page.mouse.down();
  await page.mouse.move(area.x + area.width * 0.4, area.y + area.height * 0.4);
  await page.mouse.up();
  const custom = page.locator('.population.active');
  await expect(custom).toContainText('Rectangle');
  const hook = (await custom.getAttribute('data-testid'))!;
  const graph = await pop(page, hook, true);
  await expect(graph.getByTestId('gate-handle')).toHaveCount(4);
  await expect(graph.getByTestId('gate-count')).toHaveText(await page.getByTestId('gate-count').innerText());
  await graph.getByTestId('delete-gate').click();
  await expect(page.getByTestId(hook)).toHaveCount(0);
  await expect(page.getByTestId('gate-count')).toHaveText('3,370');
  await graph.getByLabel('Child population').selectOption('ai_cd4_cm');
  await graph.getByTestId('delete-gate').click();
  await expect(page.getByTestId('gate-ai_cd4_cm')).toHaveCount(0);
  await graph.getByTestId('ai-propose-gates').click();
  await graph.getByTestId('accept-proposals').click();
  await expect(page.getByTestId('gate-ai_cd4_cm')).toBeVisible();
});

test('shares an imported FCS dataset with a mini graph without storing event columns', async ({ page }) => {
  const bytes = Object.values(generatePbmcStarterBundle().files)[0];
  await page.getByTestId('import-migrate').click();
  await page.getByTestId('file-input').setInputFiles({
    name: 'sample.fcs',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from(bytes),
  });
  await expect(page.getByTestId('fixture-switcher')).toHaveValue('local');
  const graph = await pop(page, 'popout-mini-0');
  await expect(graph.getByTestId('gate-count')).toHaveText('12,000');
  await expect(graph.getByLabel('Population', { exact: true }).locator('option')).toHaveCount(1);
  await expect(graph.locator('canvas')).toHaveAttribute(
    'aria-label',
    (await page.getByTestId('mini-plot').first().locator('canvas').getAttribute('aria-label'))!,
  );
  await graph.getByTestId('exclude-qc').check();
  await expect(page.getByTestId('gate-count')).toHaveText('10,500');
  expect(await graph.evaluate(() => localStorage.getItem('flowcyto:live-state-snapshot'))).not.toContain(
    '"columns"',
  );
});

test('uses Tauri commands, ignores duplicate events and never echoes received edits', async ({ page }) => {
  await page.addInitScript(() => {
    const calls: Array<{ command: string; args: Record<string, unknown> }> = [];
    Object.assign(window, {
      calls,
      __TAURI__: {
        core: {
          invoke: async (command: string, args: Record<string, unknown>) => {
            calls.push({ command, args });
          },
        },
        event: {
          listen: async (event: string, fn: (detail: unknown) => void) => {
            window.addEventListener(event, (e) => fn((e as CustomEvent).detail));
          },
        },
      },
    });
  });
  await page.reload();
  await expect(page.getByTestId('gate-count')).toHaveText('1,061');
  await page.getByTestId('popout-primary').click();
  await page.getByTestId('popout-strategy').click();
  const calls = await page.evaluate(() => {
    const { calls } = window as unknown as {
      calls: Array<{ command: string; args: { payload: Record<string, unknown> } }>;
    };
    const initial = calls.find((c) => c.command === 'sync_window_state')!.args.payload;
    const emit = (rev: number, theme: string) =>
      window.dispatchEvent(
        new CustomEvent('flowcyto:window-sync', {
          detail: { payload: { ...initial, senderId: 'other-window', rev, theme } },
        }),
      );
    emit(5, 'dark');
    emit(5, 'light');
    emit(4, 'light');
    return calls.filter((c) => c.command === 'open_plot_window').map((c) => c.args);
  });
  expect(calls).toEqual([
    expect.objectContaining({
      label: expect.stringMatching(/^plot-[a-zA-Z0-9_-]{1,59}$/),
      query: expect.stringContaining('view=popout&mode=plot&sample=0'),
      width: 840,
      height: 700,
    }),
    expect.objectContaining({ query: expect.stringContaining('view=popout&mode=strategy&sample=0') }),
  ]);
  await expect(page.locator('.app')).toHaveAttribute('data-theme', 'dark');
  await page.getByTestId('theme-toggle').click();
  const revisions = await page.evaluate(() => {
    const { calls } = window as unknown as {
      calls: Array<{ command: string; args: { payload: { rev: number } } }>;
    };
    return calls.filter((c) => c.command === 'sync_window_state').map((c) => c.args.payload.rev);
  });
  expect(revisions).toEqual([1, 6]);
});

test('drags the interior body of rectangle and polygon gates FlowJo-style and restores with Undo', async ({
  page,
}) => {
  // Test rectangle gate body drag (T Cells)
  await page.getByTestId('gate-ai_t_cells').click();
  await expect(page.getByTestId('gate-count')).toHaveText('5,495');
  const overlay = page.getByTestId('primary-plot').locator('.gateOverlay');
  const handles = page.getByTestId('primary-plot').getByTestId('gate-handle');
  await expect(handles).toHaveCount(4);
  const b0 = (await handles.nth(0).boundingBox())!;
  const b2 = (await handles.nth(2).boundingBox())!;
  const midX = (b0.x + b2.x) / 2;
  const midY = (b0.y + b2.y) / 2;
  const initialW = Math.abs(b2.x - b0.x);
  const initialH = Math.abs(b2.y - b0.y);

  // Hovering the interior turns cursor to grab and dragging shifts the whole gate preserving dimensions
  await page.mouse.move(midX, midY);
  await expect(overlay).toHaveClass(/hover-body/);
  await page.mouse.down();
  await page.mouse.move(midX - 160, midY - 110, { steps: 8 });
  await page.mouse.up();
  await expect(page.getByTestId('gate-count')).not.toHaveText('5,495');

  const after0 = (await handles.nth(0).boundingBox())!;
  const after2 = (await handles.nth(2).boundingBox())!;
  expect(Math.abs(Math.abs(after2.x - after0.x) - initialW)).toBeLessThan(3);
  expect(Math.abs(Math.abs(after2.y - after0.y) - initialH)).toBeLessThan(3);

  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByTestId('gate-count')).toHaveText('5,495');

  // Test polygon gate body drag (Singlets)
  await page.getByTestId('gate-ai_singlets').click();
  await expect(page.getByTestId('gate-count')).toHaveText('10,428');
  const polyHandles = page.getByTestId('primary-plot').getByTestId('gate-handle');
  const count = await polyHandles.count();
  let cx = 0,
    cy = 0;
  for (let i = 0; i < count; i++) {
    const hb = (await polyHandles.nth(i).boundingBox())!;
    cx += hb.x + hb.width / 2;
    cy += hb.y + hb.height / 2;
  }
  cx /= count;
  cy /= count;
  await page.mouse.move(cx, cy);
  await expect(overlay).toHaveClass(/hover-body/);
  await page.mouse.down();
  await page.mouse.move(cx + 90, cy - 80, { steps: 8 });
  await page.mouse.up();
  await expect(page.getByTestId('gate-count')).not.toHaveText('10,428');
  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByTestId('gate-count')).toHaveText('10,428');
});

async function checkPartition(page: Page) {
  const labels = page.locator('.primaryPlot .quad');
  await expect(labels).toHaveCount(4);
  await expect
    .poll(async () =>
      (await labels.allTextContents()).reduce((n, v) => n + Math.round(parseFloat(v.slice(2)) * 10), 0),
    )
    .toBe(1000);
}

for (const [width, height] of [
  [1280, 800],
  [1920, 1080],
]) {
  test.describe('Studio authoring at ' + width + ' × ' + height, () => {
    test.use({ viewport: { width, height } });
    test('Aurora empty stats, linked quadrant drag and manual partition', async ({ page }) => {
      const id = (key: string) => page.getByTestId(key);
      await choose(page, 'spectral');
      await page.locator('.population').filter({ hasText: '(Q2)' }).first().click();
      await expect(id('gate-count')).toHaveText('0');
      await expect(page.locator('.metrics code').nth(3)).toHaveText('—');
      await id('tab-stats').click();
      const empty = id('stats-table').locator('tbody tr').filter({ hasText: '(Q2)' });
      await expect(empty.locator('td').nth(4)).toHaveText('—');
      await expect(empty.locator('td').last()).toHaveText('—');
      await expect(empty).not.toContainText('NaN');
      await id('tab-canvas').click();
      const canvas = id('primary-plot');
      const area = (await canvas.locator('.gateOverlay').boundingBox())!;
      const before = await page.locator('.quad').allTextContents();
      await canvas.getByTestId('gate-handle').hover();
      await page.mouse.down();
      await page.mouse.move(area.x + area.width * 0.2, area.y + area.height * 0.25, { steps: 6 });
      await page.mouse.up();
      await expect.poll(() => page.locator('.quad').allTextContents()).not.toEqual(before);
      await checkPartition(page);
      await page.getByRole('button', { name: /All Events.*6,000/ }).click();
      await id('tool-quadrant').click();
      await canvas.locator('.gateOverlay').click();
      await expect(page.locator('.population').filter({ hasText: /Quadrant Q[1-4]/ })).toHaveCount(4);
      await checkPartition(page);
      await page.keyboard.press('Delete');
      await expect(page.locator('.population').filter({ hasText: /Quadrant Q[1-4]/ })).toHaveCount(0);
      await page.keyboard.press('Control+z');
      await expect(page.locator('.population').filter({ hasText: /Quadrant Q[1-4]/ })).toHaveCount(4);
    });

    test('selected histogram stays stable and inspector, scales, group and preview work', async ({
      page,
    }) => {
      const id = (key: string) => page.getByTestId(key);
      const canvas = id('primary-plot').locator('canvas');
      await expect(canvas).toHaveAttribute('width', '512');
      await expect(canvas).toHaveAttribute('data-events', '3370');
      await id('tool-rectangle').click();
      await expect(canvas).toHaveAttribute('data-events', '3370');
      await id('plot-type').selectOption('histogram');
      await expect(canvas).toHaveAttribute('width', '768');
      await expect(canvas).toHaveAttribute('data-events', '1061');
      const raster = () => canvas.evaluate((el: HTMLCanvasElement) => el.toDataURL());
      const before = await raster();
      await id('tool-range').click();
      await expect(canvas).toHaveAttribute('data-events', '1061');
      expect(await raster()).toBe(before);
      await page.keyboard.press('Escape');
      await id('plot-type').selectOption('density');
      await id('scale-x').click();
      await id('transform-select').selectOption('linear');
      await expect(id('transform-y')).toHaveValue('logicle');
      await id('scale-y').click();
      await id('transform-y').selectOption('arcsinh');
      await expect(id('transform-select')).toHaveValue('linear');
      await id('gate-inspector').click();
      const rename = page.getByLabel('Rename gate');
      await rename.fill('Memory test');
      await rename.press('Enter');
      await expect(id('gate-ai_cd4_cm')).toContainText('Memory test');
      await page.getByLabel('Boolean operation').selectOption('OR');
      await page.locator('.gateChoices').getByText('Naive · Q2').click();
      await page.getByRole('button', { name: 'Create Boolean gate' }).click();
      await expect(page.locator('.population.active')).toContainText('Memory test OR');
      await page.keyboard.press('Delete');
      await expect(page.locator('.population').filter({ hasText: 'Memory test OR' })).toHaveCount(0);
      await page.keyboard.press('Control+z');
      await expect(page.locator('.population').filter({ hasText: 'Memory test OR' })).toHaveCount(1);
      await id('gate-ai_cd4_cm').click();
      await id('sample-1').click();
      await expect(page.locator('.population.active')).toContainText('CD4 Memory');
      await id('sample-0').click();
      await id('apply-group').click();
      await expect(page.getByRole('status')).toContainText('Applied');
      await id('sample-1').click();
      await expect(id('gate-ai_cd4_cm')).toContainText('Memory test');
      await page.getByRole('button', { name: 'Undo' }).click();
      await expect(id('gate-ai_cd4_cm')).toContainText('CD4 Memory');
      await id('tab-stats').click();
      await page.getByRole('button', { name: 'Batch Group Table' }).click();
      await expect(id('batch-table').locator('tbody tr')).toHaveCount(2);
      await expect(id('batch-table')).toContainText('MFI');
      await id('tab-compensation').click();
      await expectPainted(id('comp-preview').locator('canvas'), 2);
      await page.getByLabel('Preview X').selectOption('APC-A');
      await expect(page.getByLabel('Preview X')).toHaveValue('APC-A');
      for (const tab of ['compensation', 'stats', 'layout', 'canvas']) {
        await id('tab-' + tab).click();
        await page.locator('main h1').first().waitFor();
        const overflow = await page
          .locator('html,body,.app,main,.page,.workspace,.options,.primaryPlot,.plotHeader')
          .evaluateAll((nodes) =>
            nodes.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.className),
          );
        expect(overflow).toEqual([]);
      }
    });
  });
}

test('persists promoted subsamples, axes, QC, and layout after loading another fixture', async ({ page }) => {
  const id = (key: string) => page.getByTestId(key);
  await page.getByRole('button', { name: /All Events.*12,000/ }).click();
  await id('exclude-qc').check();
  await id('tab-highdim').click();
  await id('promote-cluster').click();
  await expect(page.locator('.population.active')).toContainText('frozen');
  await expect(id('gate-count')).not.toHaveText('0');
  const count = await id('gate-count').innerText();
  await id('scale-y').click();
  await id('transform-y').selectOption('log10');
  await id('tab-layout').click();
  await page.getByLabel('Panel 1 title').fill('Durable panel');
  await page.getByRole('button', { name: 'Add panel' }).click();
  await expect(page.getByLabel('Panel 5 title')).toBeVisible();
  await id('tab-stats').click();
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: '.flowcyto.json', exact: true }).click();
  const file = await pending;
  const saved = await file.path();
  await choose(page, 'cycle');
  await id('import-migrate').click();
  const { readFile } = await import('node:fs/promises');
  await id('file-input').setInputFiles({
    name: file.suggestedFilename(),
    mimeType: 'application/json',
    buffer: await readFile(saved),
  });
  await expect(id('gate-count')).toHaveText(count);
  await expect(id('exclude-qc')).toBeChecked();
  await expect(id('transform-y')).toHaveValue('log10');
  await id('tab-layout').click();
  await expect(page.getByLabel('Panel 1 title')).toHaveValue('Durable panel');
  await expect(page.getByLabel('Panel 5 title')).toBeVisible();
});

test('bridge routes a sample, plot, gate, proposal and nested QC payload to the correct sample', async ({
  page,
}) => {
  const id = (key: string) => page.getByTestId(key);
  let send: (type: string, payload: Record<string, unknown>) => void;
  await page.routeWebSocket('ws://127.0.0.1:47831/**', (ws) => {
    send = (type, payload) => ws.send(JSON.stringify({ type, payload }));
  });
  await page.reload();
  await expect(id('repl-drawer')).toContainText('Bridge ready');
  // Never show a fake green dot when only the local WS bridge is listening (0 external MCP clients)
  await expect(id('header-connect-ai')).toContainText('Connect AI');
  await expect(id('header-ai-live-dot')).toHaveCount(0);
  // Live agent_presence connected event surfaces real client name + green dot
  send!('agent_presence', {
    clientId: 'claude-ai-999',
    clientName: 'claude-ai',
    displayName: 'Claude Desktop',
    state: 'connected',
    timestamp: new Date().toISOString(),
  });
  await expect(id('header-connect-ai')).toContainText('Claude Desktop');
  await expect(id('header-ai-live-dot')).toBeVisible();
  await expect(id('repl-drawer')).toContainText('Claude Desktop (MCP)');
  send!('agent_presence', {
    clientId: 'claude-ai-999',
    clientName: 'claude-ai',
    displayName: 'Claude Desktop',
    state: 'disconnected',
    timestamp: new Date().toISOString(),
  });
  await expect(id('header-connect-ai')).toContainText('Connect AI');
  await expect(id('header-ai-live-dot')).toHaveCount(0);
  const sampleName = 'PBMC_Stimulated_Donor1.fcs';
  send!('sample:load', { sampleName, samplePath: 'stim.fcs' });
  send!('plot:focus', { sampleName, xChannel: 'PE-A', yChannel: 'APC-A' });
  await expect(id('sample-1')).toHaveClass(/active/);
  await expect(page.getByLabel('X channel')).toHaveValue('PE-A');
  const gate = {
    id: 'incoming',
    parentId: null,
    type: 'range',
    xChannel: 'PE-A',
    min: 0.1,
    max: 0.4,
    name: 'Bridge range',
  };
  send!('workspace:update', { sampleName, gates: [gate] });
  await expect(id('gate-incoming')).toBeVisible();
  send!('gate:propose', {
    sampleName,
    workspace: { gates: [] },
    proposals: [{ gate: { ...gate, id: 'review' }, confidence: 0.93, rationale: 'Review this range' }],
  });
  await expect(id('proposal-modal')).toContainText('Review this range');
  await id('accept-proposals').click();
  await expect(id('gate-review')).toBeVisible();
  send!('qc:highlight', { sampleName, qc: { anomalousIntervals: [{ startBin: 3 }] } });
  await expect(page.getByLabel('QC bin 4', { exact: true })).toHaveClass(/pin/);
  await id('sample-0').click();
  await expect(id('gate-review')).toHaveCount(0);
});

test('native file startup and Finder events, vault round trip and installer preview', async ({ page }) => {
  const bytes = Array.from(Object.values(generatePbmcStarterBundle(240).files)[0]);
  await page.addInitScript((bytes) => {
    let saved: unknown;
    let cancelNextSave = true;
    let strictOffline = false;
    const configuredAgents = new Set<string>(['claude-desktop', 'gemini-cli']);
    const calls: string[] = [];
    const saveCalls: Array<{ command: string; args: Record<string, unknown> }> = [];
    Object.assign(window, {
      calls,
      saveCalls,
      __TAURI__: {
        core: {
          invoke: async (command: string, args: Record<string, unknown>) => {
            calls.push(command);
            if (command === 'get_opened_files') return [{ path: '/example.fcs', name: 'example.fcs' }];
            if (command === 'read_opened_file') return bytes;
            if (command === 'vault_get_root') return '/vault';
            if (command === 'vault_list_fcs') return [{ relativePath: 'sample.fcs' }];
            if (command === 'vault_write_workspace') saved = args.workspace;
            if (command === 'vault_read_workspace') return saved;
            if (command === 'detect_local_ai_clis') {
              return [
                { id: 'claude', label: 'Claude Code CLI', available: true, path: '/opt/homebrew/bin/claude' },
                { id: 'codex', label: 'Codex CLI', available: false, path: null },
                { id: 'gemini', label: 'Gemini CLI', available: true, path: '/opt/homebrew/bin/gemini' },
              ];
            }
            if (command === 'get_strict_offline_mode') return strictOffline;
            if (command === 'set_strict_offline_mode') {
              strictOffline = Boolean(args?.enabled);
              return strictOffline;
            }
            if (command === 'run_local_cli_prompt') {
              if (strictOffline) throw new Error('Strict Offline Mode blocks cloud-backed local AI CLIs.');
              return {
                ok: true,
                cliId: String(args?.cliId ?? 'claude'),
                stdout: `Mock ${String(args?.cliId ?? 'claude')} answer for FlowCyto`,
                stderr: '',
                exitCode: 0,
              };
            }
            if (command === 'get_agent_statuses') {
              return [
                'claude-code',
                'claude-desktop',
                'codex',
                'antigravity',
                'chatgpt',
                'cursor',
                'windsurf',
                'gemini-cli',
                'vscode',
              ].map((target) => ({
                target,
                configured: configuredAgents.has(target),
                configPath: `/mock/${target}.json`,
                command: configuredAgents.has(target) ? '/opt/homebrew/bin/node' : null,
                mcpScriptValid: configuredAgents.has(target),
              }));
            }
            if (command === 'ws_bridge_status') return { running: true, connectedClients: 1 };
            if (command === 'install_agent_configs') {
              if (!args?.dryRun && Array.isArray(args?.targets)) {
                for (const t of args.targets) configuredAgents.add(String(t));
              }
              return [{ configPath: '/preview' }];
            }
            if (command === 'get_platform_info') return { os: 'macos', nodeAvailable: true, nodePath: '/opt/homebrew/bin/node' };
            if (command === 'check_latest_release') return 'v9.9.9';
            if (command === 'open_download_page') return null;
            if (command === 'save_file_dialog') {
              saveCalls.push({ command, args });
              if (cancelNextSave) {
                cancelNextSave = false;
                return null;
              }
              const targetName = args.initialDir ? 'exp1-copy.flowcyto.json' : 'exp1.flowcyto.json';
              return {
                path: '/projects/exp1/' + targetName,
                name: targetName,
                directory: '/projects/exp1',
              };
            }
            if (command === 'install_signed_update') {
              throw new Error('NO_SIGNED_MANIFEST: mock release has no latest.json yet');
            }
            if (command === 'save_workspace_to_path') {
              saveCalls.push({ command, args });
              return {
                path: String(args.path),
                name: String(args.path).split('/').at(-1) ?? 'exp1.flowcyto.json',
                directory: '/projects/exp1',
              };
            }
          },
        },
        event: {
          listen: async (event: string, fn: (detail: unknown) => void) => {
            window.addEventListener(event, (e) => fn((e as CustomEvent).detail));
          },
        },
      },
    });
  }, bytes);
  await page.reload();
  const id = (key: string) => page.getByTestId(key);
  await expect(id('fixture-switcher')).toHaveValue('local');
  await expect(id('gate-count')).toHaveText('240');
  await expect(id('desktop-update-badge')).toHaveText('Update available: v9.9.9');
  await id('desktop-update-badge').click();
  await expect
    .poll(() =>
      page.evaluate(() => {
        const c = (window as unknown as { calls: string[] }).calls;
        return c.includes('install_signed_update') && c.includes('open_download_page');
      }),
    )
    .toBe(true);
  await id('header-connect-ai').click();
  await expect(id('desktop-ai-wizard')).toBeVisible();
  // Already-configured apps show persistent ✓ Linked badges and clear "already linked" status without asking to restart again
  await expect(id('wizard-connected-apps')).toContainText('Claude Desktop · Gemini CLI');
  await expect(id('wizard-linked-summary')).toContainText('2 of 9 linked');
  await expect(id('ai-linked-claude-desktop')).toBeVisible();
  await expect(id('ai-linked-gemini-cli')).toBeVisible();
  await expect(id('wizard-already-linked')).toContainText('Claude Desktop is already linked');
  await expect(id('wizard-preview-connect')).toHaveText('Re-apply Claude Desktop Config');
  await id('ai-app-gemini-cli').click();
  await expect(id('wizard-already-linked')).toContainText('gemini mcp list');
  // Unconfigured app shows Connect button -> links -> flips tile to ✓ Linked
  await id('ai-app-cursor').click();
  await expect(id('wizard-preview-connect')).toHaveText('Connect Cursor');
  await id('wizard-preview-connect').click();
  await expect(id('wizard-connect-preview')).toBeVisible();
  await id('wizard-confirm-connect').click();
  await expect(id('wizard-connect-done')).toContainText('Connected to Cursor!');
  await expect(id('ai-linked-cursor')).toBeVisible();
  await expect(id('wizard-linked-summary')).toContainText('3 of 9 linked');
  await expect(id('wizard-connected-apps')).toContainText('Cursor');
  // Direct in-app Local CLI chat works inside FlowCyto and respects Strict Offline Mode
  await expect(id('desktop-local-cli-chat')).toBeVisible();
  await id('local-cli-prompt-input').fill('Review my gates');
  await id('local-cli-send').click();
  await expect(id('local-cli-reply')).toContainText('Mock claude answer for FlowCyto');
  await id('strict-offline-toggle').check();
  await expect(id('strict-offline-notice')).toBeVisible();
  await id('strict-offline-toggle').uncheck();
  await page.keyboard.press('Escape');
  await expect(page.getByLabel('X channel')).toHaveValue('FSC-A');
  await expect(page.getByLabel('Y channel')).toHaveValue('SSC-A');
  await id('exclude-qc').check();
  await expect(id('header-save-workspace').locator('.dirtyDot')).toBeVisible();
  // First click simulates user cancelling the OS Save dialog: dirty dot must remain visible
  await id('header-save-workspace').click();
  await expect(id('header-save-workspace').locator('.dirtyDot')).toBeVisible();
  // Second click chooses /projects/exp1/exp1.flowcyto.json: clears dirty dot and remembers path
  await id('header-save-workspace').click();
  await expect(id('header-save-workspace').locator('.dirtyDot')).toHaveCount(0);
  await expect(id('sidebar-saved-location')).toContainText('exp1.flowcyto.json');
  // Subsequent Save overwrites in place via save_workspace_to_path without re-opening the Save dialog
  await id('exclude-qc').uncheck();
  await expect(id('header-save-workspace').locator('.dirtyDot')).toBeVisible();
  await id('header-save-workspace').click();
  await expect(id('header-save-workspace').locator('.dirtyDot')).toHaveCount(0);
  // Save As opens save_file_dialog again seeded with the remembered folder and filename
  await id('header-save-menu').click();
  await expect(id('header-save-dropdown')).toBeVisible();
  await id('header-save-as').click();
  await expect(id('sidebar-saved-location')).toContainText('exp1-copy.flowcyto.json');
  const saveLog = await page.evaluate(
    () => (window as unknown as { saveCalls: Array<{ command: string; args: Record<string, unknown> }> }).saveCalls,
  );
  expect(saveLog.map((entry) => entry.command)).toEqual([
    'save_file_dialog',
    'save_file_dialog',
    'save_workspace_to_path',
    'save_file_dialog',
  ]);
  expect(saveLog[2].args.path).toBe('/projects/exp1/exp1.flowcyto.json');
  expect(saveLog[3].args.initialDir).toBe('/projects/exp1');
  expect(saveLog[3].args.defaultName).toBe('exp1.flowcyto.json');
  await id('exclude-qc').check();
  await id('import-migrate').click();
  await page.getByRole('button', { name: 'Save to Vault' }).click();
  await expect(id('migration-modal')).toContainText('Saved workspace');
  await page.getByRole('button', { name: 'Preview Config Paths' }).click();
  await expect(id('agent-install-preview')).toBeVisible();
  await page.getByRole('button', { name: 'Confirm Install' }).click();
  await expect(id('migration-modal')).toContainText('Installed for codex');
  await page.keyboard.press('Escape');
  await id('exclude-qc').uncheck();
  await id('import-migrate').click();
  await page.getByRole('button', { name: 'Open from Vault' }).click();
  await expect(id('exclude-qc')).toBeChecked();
  await page.evaluate(() =>
    window.dispatchEvent(
      new CustomEvent('flowcyto:open-file', {
        detail: { payload: { name: 'later.fcs', path: '/later.fcs' } },
      }),
    ),
  );
  await expect(id('exclude-qc')).not.toBeChecked();
});

test('edits polygon vertices, rotates and nudges an ellipse, then drills down', async ({ page }) => {
  const id = (key: string) => page.getByTestId(key);
  const handles = id('primary-plot').getByTestId('gate-handle');
  const overlay = id('primary-plot').locator('.gateOverlay');
  await id('gate-ai_singlets').click();
  const n = await handles.count();
  const [a, b] = await Promise.all([handles.nth(0).boundingBox(), handles.nth(1).boundingBox()]);
  await page.keyboard.down('Shift');
  await page.mouse.click((a!.x + b!.x + a!.width) / 2, (a!.y + b!.y + a!.height) / 2);
  await page.keyboard.up('Shift');
  await expect(handles).toHaveCount(n + 1);
  await handles.nth(1).click({ modifiers: ['Alt'] });
  await expect(handles).toHaveCount(n);
  await id('tool-ellipse').click();
  const box = (await overlay.boundingBox())!;
  const x = box.x + box.width / 2,
    y = box.y + box.height / 2;
  await page.mouse.move(x - 90, y - 55);
  await page.mouse.down();
  await page.mouse.move(x + 90, y + 55);
  await page.mouse.up();
  await expect(handles).toHaveCount(4);
  await page.getByTitle('Rotate ellipse').hover();
  await page.mouse.down();
  await page.mouse.move(x - 60, y - 50, { steps: 4 });
  await page.mouse.up();
  await expect(overlay.locator('ellipse')).not.toHaveAttribute('transform', /^rotate\(0 /);
  const left = (await handles.nth(2).boundingBox())!.x;
  await page.keyboard.press('Shift+ArrowRight');
  await expect.poll(async () => (await handles.nth(2).boundingBox())!.x).toBeGreaterThan(left + 3);
  const [graph] = await Promise.all([page.waitForEvent('popup'), page.mouse.dblclick(x + 32, y)]);
  await expect(graph.getByLabel('Population', { exact: true }).locator('option:checked')).toContainText(
    'Ellipse',
  );
  await expect(graph).toHaveURL(/drill=1/);
  await expect
    .poll(async () => {
      const plotted = await graph.locator('canvas').getAttribute('data-events');
      const popCount = (await graph.getByTestId('gate-count').innerText()).replace(/,/g, '');
      const mainCount = (await id('gate-count').innerText()).replace(/,/g, '');
      return (
        !!plotted &&
        Number(plotted) > 0 &&
        Number(plotted) < 5000 &&
        plotted === popCount &&
        plotted === mainCount
      );
    })
    .toBe(true);
  await id('popout-primary').click();
  await id('popout-primary').click();
  expect(page.context().pages()).toHaveLength(3);
});

test('traps modal focus, restores the trigger and recalls QC-filtered console stats', async ({ page }) => {
  const id = (key: string) => page.getByTestId(key);
  for (const [trigger, modal] of [
    ['import-migrate', 'migration-modal'],
    ['ai-propose-gates', 'proposal-modal'],
  ]) {
    await id(trigger).click();
    await expect(id(modal)).toBeVisible();
    for (const key of ['Shift+Tab', 'Tab', 'Tab', 'Tab', 'Tab', 'Tab']) {
      await page.keyboard.press(key);
      expect(await id(modal).evaluate((node) => node.contains(document.activeElement))).toBe(true);
    }
    await page.keyboard.press('Escape');
    await expect(id(trigger)).toBeFocused();
  }
  await id('exclude-qc').check();
  await id('repl-toggle').click();
  const input = id('repl-input');
  await input.fill('stats');
  await input.press('Enter');
  await expect(page.locator('.answer tbody tr').first()).toContainText('10,500');
  await input.press('ArrowUp');
  await expect(input).toHaveValue('stats');
  await input.press('ArrowDown');
  await expect(input).toHaveValue('');
  await page.getByLabel('Raw JSON').check();
  await expect(page.locator('.answer pre')).toContainText('"count": 10500');
});

test('web Save and Save As use File System Access picker when supported and handle cancel cleanly', async ({
  page,
}) => {
  await page.addInitScript(() => {
    let pickCount = 0;
    const writes: Array<{ name: string; bytes: number }> = [];
    const suggestedNames: string[] = [];
    Object.assign(window, {
      __pickerWrites: writes,
      __pickerSuggested: suggestedNames,
      showSaveFilePicker: async (opts?: { suggestedName?: string }) => {
        pickCount += 1;
        suggestedNames.push(opts?.suggestedName ?? '');
        if (pickCount === 1) {
          throw new DOMException('The user aborted a request.', 'AbortError');
        }
        const chosenName = pickCount === 2 ? 'my-panel.flowcyto.json' : 'my-panel-v2.flowcyto.json';
        return {
          name: chosenName,
          createWritable: async () => ({
            write: async (data: Blob | Uint8Array | string) => {
              const size =
                typeof data === 'string'
                  ? data.length
                  : data instanceof Blob
                    ? data.size
                    : data.byteLength;
              writes.push({ name: chosenName, bytes: size });
            },
            close: async () => {},
          }),
        };
      },
    });
  });
  await page.reload();
  const id = (key: string) => page.getByTestId(key);
  await id('exclude-qc').check();
  await expect(id('header-save-workspace').locator('.dirtyDot')).toBeVisible();
  // First Save cancels in picker -> dirty dot remains
  await id('header-save-workspace').click();
  await expect(id('header-save-workspace').locator('.dirtyDot')).toBeVisible();
  // Second Save picks my-panel.flowcyto.json -> dirty clears and sidebar shows filename
  await id('header-save-workspace').click();
  await expect(id('header-save-workspace').locator('.dirtyDot')).toHaveCount(0);
  await expect(id('sidebar-saved-location')).toContainText('my-panel.flowcyto.json');
  // Third Save after editing writes straight to the remembered handle without re-prompting
  await id('exclude-qc').uncheck();
  await id('header-save-workspace').click();
  await expect(id('header-save-workspace').locator('.dirtyDot')).toHaveCount(0);
  // Save As opens picker again with remembered suggestedName
  await id('sidebar-save-as').click();
  await expect(id('sidebar-saved-location')).toContainText('my-panel-v2.flowcyto.json');
  const summary = await page.evaluate(() => ({
    suggested: (window as unknown as { __pickerSuggested: string[] }).__pickerSuggested,
    writes: (window as unknown as { __pickerWrites: Array<{ name: string; bytes: number }> }).__pickerWrites,
  }));
  expect(summary.suggested).toEqual([
    'pbmc.flowcyto.json',
    'pbmc.flowcyto.json',
    'my-panel.flowcyto.json',
  ]);
  expect(summary.writes.map((w) => w.name)).toEqual([
    'my-panel.flowcyto.json',
    'my-panel.flowcyto.json',
    'my-panel-v2.flowcyto.json',
  ]);
  expect(summary.writes.every((w) => w.bytes > 100)).toBe(true);
});

test('Send to SigCurve live BroadcastChannel sync and URL-hash raw-deflate handoff roundtrip', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const openedUrls: string[] = [];
    const bcReceived: unknown[] = [];
    let ackLive = false;
    Object.assign(window, {
      __sigcurveOpenedUrls: openedUrls,
      __sigcurveBcReceived: bcReceived,
      __setSigCurveAck: (v: boolean) => {
        ackLive = v;
      },
      open: (url?: string | URL) => {
        openedUrls.push(String(url ?? ''));
        return null;
      },
    });
    const listener = new BroadcastChannel('biosuite-handoff-v1');
    listener.onmessage = (e) => {
      const msg = e.data as { type?: string; payload?: { handoffId?: string } };
      if (msg?.type === 'suite_handoff') {
        bcReceived.push(msg.payload);
        if (ackLive) {
          listener.postMessage({
            type: 'suite_handoff_ack',
            handoffId: msg.payload?.handoffId,
            ok: true,
          });
        }
      }
    };
  });
  await page.reload();
  const id = (key: string) => page.getByTestId(key);
  await id('tab-stats').click();
  await expect(id('send-to-sigcurve')).toHaveText('Send to SigCurve →');

  // First click (no live SigCurve tab ACK): opens URL hash #handoff=z1.<raw-deflate-base64url>
  await id('send-to-sigcurve').click();
  await expect(id('send-to-sigcurve')).toHaveText('Sync to SigCurve ↻');
  const urls = await page.evaluate(() => (window as unknown as { __sigcurveOpenedUrls: string[] }).__sigcurveOpenedUrls);
  expect(urls).toHaveLength(1);
  expect(urls[0]).toMatch(/^https:\/\/jameshyojaelee\.github\.io\/SigCurve\/#handoff=z1\.[A-Za-z0-9_-]+$/);

  // Verify the URL hash inflates cleanly with raw RFC 1951 deflate (matching SigCurve fflate.inflateSync)
  const b64url = urls[0].split('#handoff=z1.')[1];
  const { inflateRawSync } = await import('node:zlib');
  const padded = b64url.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (b64url.length % 4)) % 4);
  const inflated = JSON.parse(inflateRawSync(Buffer.from(padded, 'base64')).toString('utf8')) as {
    protocol: string;
    legacyProtocol?: string;
    sourceApp: string;
    handoffId: string;
    tables: Array<{ id: string; rowTitles: string[]; columns: Array<{ name: string; values: unknown[] }> }>;
    pzfxXml?: string;
  };
  expect(inflated.protocol).toBe('osi-handoff-v2');
  expect(inflated.sourceApp.toLowerCase()).toBe('flowcyto');
  expect(inflated.pzfxXml).toBeUndefined();
  expect(inflated.tables.map((t) => t.id)).toEqual(['fc-pct-parent', 'fc-mfi']);
  expect(inflated.tables[0].rowTitles.length).toBeGreaterThanOrEqual(2);

  // Second click with live SigCurve tab ACKing via BroadcastChannel: syncs live without opening new tab
  await page.evaluate(() => (window as unknown as { __setSigCurveAck: (v: boolean) => void }).__setSigCurveAck(true));
  await id('send-to-sigcurve').click();
  await expect(page.locator('.toast')).toContainText('Synced live to open SigCurve tab');
  const urlsAfter = await page.evaluate(
    () => (window as unknown as { __sigcurveOpenedUrls: string[] }).__sigcurveOpenedUrls,
  );
  expect(urlsAfter).toHaveLength(1);
});

test('numeric $FIL FCS files auto-resolve cleanly and support keyword display rules + inline rename', async ({
  page,
}) => {
  const { parseFcs, writeFcs } = await import('@flowcyto/cyto-core');
  const baseBytes = Object.values(generatePbmcStarterBundle(160).files)[0];
  const parsed = parseFcs(baseBytes);
  const makeNumericFcs = (kw: Record<string, string>, shift: number) =>
    Buffer.from(
      writeFcs({
        ...parsed,
        columns: parsed.columns.map((col, idx) => {
          const out = new Float32Array(col.length);
          for (let i = 0; i < col.length; i++) out[i] = col[i] + shift * (idx + 1);
          return out;
        }),
        keywords: { ...parsed.keywords, ...kw },
      }),
    );

  const fcsRenamedOnDisk = makeNumericFcs(
    { $FIL: '99887766.fcs', 'SPECIMEN NAME': 'CohortA', 'TUBE NAME': 'Veh_Tube1', 'WELL ID': 'A01' },
    1,
  );
  const fcsNumericDisk = makeNumericFcs(
    { $FIL: '142857001.fcs', 'SPECIMEN NAME': 'CohortA', 'TUBE NAME': 'Drug_Tube2', 'WELL ID': 'A02' },
    2,
  );

  const id = (key: string) => page.getByTestId(key);
  await id('import-migrate').click();
  await id('migration-modal').getByTestId('file-input').setInputFiles([
    { name: 'WT_Control.fcs', mimeType: 'application/octet-stream', buffer: fcsRenamedOnDisk },
    { name: '142857001.fcs', mimeType: 'application/octet-stream', buffer: fcsNumericDisk },
  ]);

  // Smart Auto immediately shows human-readable disk filename + FCS Tube/Specimen instead of raw numbers
  await expect(id('sample-0')).toContainText('WT_Control');
  await expect(id('sample-1')).toContainText('CohortA · Drug_Tube2');

  // Customize via Sample Display Names modal using Well + Tube template and check duplicate warning + reset
  await id('customize-sample-names-btn').click();
  await expect(id('sample-names-preview-table')).toBeVisible();
  await id('sample-name-mode').selectOption('template');
  await id('sample-name-template').fill('{SPECIMEN NAME}');
  await expect(id('sample-names-dup-warn')).toBeVisible();
  await id('sample-name-template').fill('{WELL ID} · {TUBE NAME}');
  await expect(id('sample-names-dup-warn')).toHaveCount(0);
  await expect(id('sample-preview-0')).toContainText('A01 · Veh_Tube1');
  await expect(id('sample-preview-1')).toContainText('A02 · Drug_Tube2');
  await id('sample-override-1').fill('Drug 10uM Donor 1');
  await expect(id('sample-preview-1')).toContainText('Drug 10uM Donor 1');
  await id('sample-names-apply').click();

  await expect(id('sample-0')).toContainText('A01 · Veh_Tube1');
  await expect(id('sample-1')).toContainText('Drug 10uM Donor 1');

  // Inline rename directly in sidebar via real hover (no force: true)
  await id('sample-0').hover();
  await id('rename-sample-0').click();
  await id('rename-sample-input-0').fill('Vehicle Donor 1');
  await id('rename-sample-input-0').press('Enter');
  await expect(id('sample-0')).toContainText('Vehicle Donor 1');

  // Canvas header inline rename + Escape cancel guard + pop-out live sync
  const [graph] = await Promise.all([page.waitForEvent('popup'), id('popout-primary').click()]);
  await expect(graph.getByLabel('Sample')).toContainText('Vehicle Donor 1');

  await id('header-rename-sample-btn').click();
  await id('header-rename-sample-input').fill('Cancelled Name');
  await id('header-rename-sample-input').press('Escape');
  await expect(page.locator('.pageTitle h1')).toHaveText('Vehicle Donor 1');

  await id('header-rename-sample-btn').click();
  await id('header-rename-sample-input').fill('Vehicle Donor 1 Live');
  await id('header-rename-sample-input').press('Enter');
  await expect(page.locator('.pageTitle h1')).toHaveText('Vehicle Donor 1 Live');
  await expect(graph.getByLabel('Sample')).toContainText('Vehicle Donor 1 Live');
  await graph.close();

  // Verify Reset defaults clears saved template and overrides cleanly
  await id('customize-sample-names-btn').click();
  await id('sample-names-reset').click();
  await expect(id('sample-preview-0')).toContainText('WT_Control');
  await expect(id('sample-preview-1')).toContainText('CohortA · Drug_Tube2');
  await id('sample-names-apply').click();
  await expect(id('sample-0')).toContainText('WT_Control');
  await expect(id('sample-1')).toContainText('CohortA · Drug_Tube2');

  // Re-apply custom names and verify propagation to Stats & Assays Batch Group Table
  await id('header-rename-sample-btn').click();
  await id('header-rename-sample-input').fill('Vehicle Donor 1');
  await id('header-rename-sample-input').press('Enter');
  await id('tab-stats').click();
  await page.getByRole('button', { name: 'Batch Group Table' }).click();
  await expect(id('batch-table')).toContainText('Vehicle Donor 1');
  await expect(id('batch-table')).toContainText('CohortA · Drug_Tube2');
});

test('exports pre-gated compensated FCS 3.1 file and batch ZIP directly from Stats & Assays', async ({ page }) => {
  await page.getByTestId('tab-stats').click();
  await expect(page.getByTestId('fcs-export-panel')).toBeVisible();

  // Select a gated population and export compensated float32 .fcs
  const gateSelect = page.getByTestId('fcs-export-gate-select');
  const gateValues = await gateSelect.locator('option').evaluateAll((opts) =>
    opts.map((o) => ({ value: (o as HTMLOptionElement).value, text: o.textContent ?? '' })),
  );
  const firstGated = gateValues.find((o) => o.value !== 'root')!;
  expect(firstGated).toBeDefined();
  await gateSelect.selectOption(firstGated.value);

  const [singleDl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('export-fcs-single').click(),
  ]);
  expect(singleDl.suggestedFilename()).toMatch(/\.fcs$/);
  const singlePath = await singleDl.path();
  const parsed = parseFcs(fs.readFileSync(singlePath!));
  expect(parsed.version).toBe('FCS3.1');
  expect(parsed.dataType).toBe('F');
  expect(parsed.eventCount).toBeGreaterThan(0);
  expect(parsed.eventCount).toBeLessThan(12000);
  expect(parsed.spillover).toBeUndefined();
  expect(parsed.keywords.FLOWCYTO_COMPENSATED).toBe('true');
  expect(parsed.keywords.FLOWCYTO_GATE_ID).toBe(firstGated.value);

  // Batch export across all loaded biological samples into one ZIP
  const [batchDl] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('export-fcs-batch').click(),
  ]);
  expect(batchDl.suggestedFilename()).toMatch(/\.zip$/);
  const batchPath = await batchDl.path();
  const files = extractZipArchive(fs.readFileSync(batchPath!));
  const fcsEntries = Object.entries(files).filter(([name]) => name.endsWith('.fcs'));
  expect(fcsEntries.length).toBeGreaterThanOrEqual(2);
  for (const [, bytes] of fcsEntries) {
    const ds = parseFcs(bytes);
    expect(ds.version).toBe('FCS3.1');
    expect(ds.eventCount).toBeGreaterThan(0);
    expect(ds.keywords.FLOWCYTO_COMPENSATED).toBe('true');
  }
});
