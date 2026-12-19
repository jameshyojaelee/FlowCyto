import { writeFcs } from '@flowcyto/cyto-core';
import { test as base, expect, type Locator, type Page } from '@playwright/test';

async function settledText(page: Page, locator: Locator): Promise<string> {
  let prev = await locator.innerText();
  let stable = 0;
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(60);
    const cur = await locator.innerText();
    if (cur === prev) {
      stable++;
      if (stable >= 2) return cur;
    } else {
      prev = cur;
      stable = 0;
    }
  }
  return prev;
}

const test = base.extend({
  page: async ({ page, baseURL }, use) => {
    const errors: string[] = [];
    page.context().on('page', (window) => window.on('pageerror', (error) => errors.push(error.message)));
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(message.text());
    });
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

test('C-7: singular embedded $SPILLOVER shows inline error instead of white-screening Compensation tab', async ({
  page,
}) => {
  const fcsBytes = writeFcs({
    version: 'FCS3.0',
    sampleName: 'singular-spill.fcs',
    modality: 'conventional',
    byteOrder: 'LE',
    dataType: 'F',
    delimiter: '/',
    eventCount: 20,
    channels: [
      {
        index: 1,
        name: 'FL1-A',
        stain: 'FITC',
        label: 'FITC (FL1-A)',
        range: 262144,
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        isScatterOrTime: false,
      },
      {
        index: 2,
        name: 'FL2-A',
        stain: 'PE',
        label: 'PE (FL2-A)',
        range: 262144,
        bits: 32,
        amplification: [0, 0],
        gain: 1,
        isScatterOrTime: false,
      },
    ],
    columns: [
      Float32Array.from({ length: 20 }, (_, i) => (i + 1) * 1000),
      Float32Array.from({ length: 20 }, (_, i) => (i + 1) * 500),
    ],
    spillover: {
      channels: ['FL1-A', 'FL2-A'],
      matrix: [
        [1, 1],
        [1, 1],
      ],
      sourceKeyword: '$SPILLOVER',
    },
    keywords: {},
  });

  await page.getByTestId('import-migrate').click();
  await page.getByTestId('file-input').setInputFiles({
    name: 'singular-spill.fcs',
    mimeType: 'application/octet-stream',
    buffer: Buffer.from(fcsBytes),
  });
  await expect(page.getByTestId('migration-modal')).toBeHidden();

  await page.getByTestId('tab-compensation').click();
  await expect(page.getByTestId('comp-error')).toBeVisible();
  await expect(page.getByTestId('reset-identity')).toBeVisible();
  await page.getByTestId('reset-identity').click();
  await expect(page.getByTestId('comp-error')).toHaveCount(0);
});

test('H-25: drawing a rectangle over Q2 on compatible CD45RA/CCR7 plot captures sibling events under CD4+', async ({
  page,
}) => {
  await page.getByTestId('tool-rectangle').click();
  await expect(page.locator('.drawHint')).toContainText('Child of CD4+');
  const area = (await page.locator('.primaryPlot .gateOverlay').boundingBox())!;
  // Drag over Q2 (top-right cluster)
  await page.mouse.move(area.x + area.width * 0.55, area.y + area.height * 0.05);
  await page.mouse.down();
  await page.mouse.move(area.x + area.width * 0.95, area.y + area.height * 0.45, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator('.population.active')).toContainText('Rectangle');
  await expect
    .poll(async () => Number((await page.getByTestId('gate-count').innerText()).replace(/,/g, '')))
    .toBeGreaterThan(100);
});

test('H-26: GateInspector filters deleted checked gates cleanly without throwing TypeError', async ({
  page,
}) => {
  await page.getByTestId('gate-ai_cells').click();
  const [popout] = await Promise.all([
    page.waitForEvent('popup'),
    page.getByTestId('popout-primary').click(),
  ]);
  await expect(popout.getByTestId('popout-graph-window')).toBeVisible();

  await page.getByTestId('gate-inspector').click();
  await page.locator('.gateChoices label', { hasText: 'CD8+' }).locator('input').check();

  // Delete CD8+ in the pop-out window
  for (const label of ['Singlets', 'Live', 'Lymphocytes', 'T Cells', 'CD8+']) {
    await popout.getByLabel('Child population').selectOption({ label });
  }
  await popout.getByTestId('delete-gate').click();
  await expect(page.getByTestId('gate-ai_cd8_t')).toHaveCount(0);

  // Create Boolean gate button should now be disabled (only 1 valid ref left for AND) and never crash
  await expect(page.getByRole('button', { name: 'Create Boolean gate' })).toBeDisabled();
  await popout.close();
});

test('H-29 + M-31 + L-11: Escape cancels drag, mid-drag Undo preserves Redo, and pointercancel does not pollute Undo', async ({
  page,
}) => {
  await page.getByTestId('gate-ai_cells').click();
  const count = page.getByTestId('gate-count');
  const initialCount = await count.innerText();
  const handle = page.getByTestId('primary-plot').getByTestId('gate-handle').first();

  // L-11: pointercancel reverts without enabling Undo
  const box0 = (await handle.boundingBox())!;
  await page.mouse.move(box0.x + 4, box0.y + 4);
  await page.mouse.down();
  await page.mouse.move(box0.x + 45, box0.y + 30, { steps: 4 });
  await page.locator('.primaryPlot .gateOverlay').dispatchEvent('pointercancel');
  await page.mouse.up();
  await expect(count).toHaveText(initialCount);
  await expect(page.getByRole('button', { name: 'Undo' })).toBeDisabled();

  // M-31: Escape cancels drag cleanly without committing
  const box1 = (await handle.boundingBox())!;
  await page.mouse.move(box1.x + 4, box1.y + 4);
  await page.mouse.down();
  await page.mouse.move(box1.x + 60, box1.y + 40, { steps: 5 });
  await expect(count).not.toHaveText(initialCount);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(count).toHaveText(initialCount);
  await expect(page.getByRole('button', { name: 'Undo' })).toBeDisabled();

  // H-29 + post-fix audit: Completed drag followed by mid-drag Cmd+Z / Delete / Cmd+K blocked;
  // Escape cancels cleanly and post-drag Cmd+Z still restores Undo & Redo.
  const box2 = (await handle.boundingBox())!;
  await page.mouse.move(box2.x + 4, box2.y + 4);
  await page.mouse.down();
  await page.mouse.move(box2.x + 65, box2.y + 35, { steps: 6 });
  await page.mouse.up();
  await expect(page.getByRole('button', { name: 'Undo' })).toBeEnabled();
  await expect(count).not.toHaveText(initialCount);
  const afterFirstDrag = await settledText(page, count);

  const box3 = (await handle.boundingBox())!;
  await page.mouse.move(box3.x + 4, box3.y + 4);
  await page.mouse.down();
  await page.mouse.move(box3.x + 80, box3.y + 50, { steps: 5 });
  await expect(count).not.toHaveText(afterFirstDrag);
  const midDragCount = await settledText(page, count);

  await page.keyboard.press('Control+z');
  await expect(count).toHaveText(midDragCount);
  await expect(page.getByRole('button', { name: 'Redo' })).toBeDisabled();

  await page.keyboard.press('Delete');
  await expect(page.getByTestId('gate-ai_cells')).toHaveCount(1);
  await expect(count).toHaveText(midDragCount);

  await page.keyboard.press('Control+k');
  await expect(page.getByTestId('command-palette')).toHaveCount(0);

  await page.mouse.move(box3.x + 110, box3.y + 65, { steps: 3 });
  await expect(count).not.toHaveText(afterFirstDrag);
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await expect(count).toHaveText(afterFirstDrag);

  await page.keyboard.press('Control+z');
  await expect(count).toHaveText(initialCount);
  await expect(page.getByRole('button', { name: 'Redo' })).toBeEnabled();
});

test('mid-drag remote gate deletion does not resurrect the deleted gate', async ({ page }) => {
  await page.getByTestId('gate-ai_cd8_t').click();
  const count = page.getByTestId('gate-count');
  const initialCount = await count.innerText();

  const [popout] = await Promise.all([
    page.waitForEvent('popup'),
    page.getByTestId('popout-primary').click(),
  ]);
  await expect(popout.getByTestId('popout-graph-window')).toBeVisible();
  await expect(popout.getByLabel('Population', { exact: true })).toHaveValue('ai_cd8_t');

  // Start dragging CD8+ handle in main window so s.gates changes mid-drag
  const handle = page.getByTestId('primary-plot').getByTestId('gate-handle').first();
  const box = (await handle.boundingBox())!;
  await page.mouse.move(box.x + 4, box.y + 4);
  await page.mouse.down();
  await page.mouse.move(box.x + 55, box.y + 40, { steps: 5 });
  await expect(count).not.toHaveText(initialCount);

  // Delete CD8+ remotely from popout while main window drag is still active
  await popout.getByTestId('delete-gate').click();
  await expect(page.getByTestId('gate-ai_cd8_t')).toHaveCount(0);
  await expect(popout.getByLabel('Population', { exact: true }).locator('option[value="ai_cd8_t"]')).toHaveCount(0);

  // Moving and releasing the mouse in main must NOT resurrect CD8+
  await page.mouse.move(box.x + 90, box.y + 60, { steps: 4 });
  await page.mouse.up();
  await expect(page.getByTestId('gate-ai_cd8_t')).toHaveCount(0);
  await expect(popout.getByLabel('Population', { exact: true }).locator('option[value="ai_cd8_t"]')).toHaveCount(0);
  await popout.close();
});

test('bridge gate:remove on a non-active sample preserves Undo history', async ({ page }) => {
  let send: (type: string, payload: Record<string, unknown>) => void;
  await page.routeWebSocket('ws://127.0.0.1:47831/**', (ws) => {
    send = (type, payload) => ws.send(JSON.stringify({ type, payload }));
  });
  await page.reload();
  await expect(page.getByTestId('repl-drawer')).toContainText('Bridge connected');
  await expect(page.getByTestId('sample-0')).toHaveClass(/active/);

  // Remove a leaf gate on Sample 1 while Sample 0 is active
  send!('gate:remove', {
    sampleName: 'PBMC_Stimulated_Donor1.fcs',
    gateId: 'ai_cd8_t',
  });
  await expect(page.getByTestId('sample-1')).toHaveClass(/active/);
  await expect(page.getByTestId('gate-ai_cd8_t')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Undo' })).toBeEnabled();

  await page.getByRole('button', { name: 'Undo' }).click();
  await expect(page.getByTestId('gate-ai_cd8_t')).toHaveCount(1);
});

test('imports .flowcyto workspace file cleanly via migration dialog', async ({ page }) => {
  const id = (key: string) => page.getByTestId(key);
  await id('exclude-qc').check();
  await expect(id('gate-count')).not.toHaveText(/^(0|1,061)$/);
  const expectedCount = await id('gate-count').innerText();
  await id('tab-stats').click();
  const pending = page.waitForEvent('download');
  await page.getByRole('button', { name: '.flowcyto.json', exact: true }).click();
  const file = await pending;
  const savedPath = await file.path();
  const { readFile } = await import('node:fs/promises');
  const bytes = await readFile(savedPath);

  await id('fixture-switcher').selectOption('cycle');
  await expect(id('fixture-switcher')).toHaveValue('cycle');
  await expect(page.getByLabel('Computing', { exact: true })).toBeHidden();

  await id('import-migrate').click();
  await expect(id('file-input')).toHaveAttribute('accept', /\.flowcyto/);
  await id('file-input').setInputFiles({
    name: 'exported-session.flowcyto',
    mimeType: 'application/vnd.flowcyto.workspace+json',
    buffer: bytes,
  });
  await expect(id('migration-modal')).toBeHidden();
  await expect(id('fixture-switcher')).toHaveValue('pbmc');
  await expect(id('exclude-qc')).toBeChecked();
  await expect(id('gate-count')).toHaveText(expectedCount);
});

test('pop-out child button cascades windows, hides Import/Migrate in pop-out palette, and invokes open_plot_window in Tauri', async ({
  page,
}) => {
  await page.getByTestId('gate-ai_cells').click();
  const [popout] = await Promise.all([
    page.waitForEvent('popup'),
    page.getByTestId('popout-primary').click(),
  ]);
  await expect(popout.getByTestId('popout-graph-window')).toBeVisible();

  // Pop-out command palette must omit Import / Migrate
  await popout.keyboard.press('Meta+k');
  await expect(popout.getByTestId('command-palette')).toBeVisible();
  await expect(popout.getByRole('button', { name: 'Import / Migrate' })).toHaveCount(0);
  await popout.keyboard.press('Escape');
  await expect(popout.getByTestId('command-palette')).toHaveCount(0);

  // Pop Out Child opens child graph window
  const [child] = await Promise.all([
    popout.waitForEvent('popup'),
    popout.getByTestId('popout-child').click(),
  ]);
  await expect(child.getByTestId('popout-graph-window')).toBeVisible();
  await expect(child.getByLabel('Population', { exact: true })).toHaveValue('ai_singlets');
  await child.close();
  await popout.close();

  // Verify pop-out window in Tauri mode invokes open_plot_window for Pop Out Child
  await page.getByTestId('theme-toggle').click();
  const snap = await page.evaluate(() =>
    JSON.parse(localStorage.getItem('flowcyto:live-state-snapshot') ?? 'null'),
  );
  expect(snap?.session).toBeTruthy();

  await page.addInitScript(() => {
    const tauriCalls: Array<{ command: string; args: Record<string, unknown> }> = [];
    Object.assign(window, {
      tauriCalls,
      __TAURI__: {
        core: {
          invoke: async (command: string, args: Record<string, unknown>) => {
            tauriCalls.push({ command, args });
          },
        },
        event: {
          listen: async () => () => {},
        },
      },
    });
  });

  await page.goto(
    `/?view=popout&mode=plot&sample=0&gate=ai_cells&session=${encodeURIComponent(snap.session)}&opener=${encodeURIComponent(snap.senderId)}`,
  );
  await expect(page.getByTestId('popout-graph-window')).toBeVisible();
  await page.getByTestId('popout-child').click();

  const openCalls = await page.evaluate(() =>
    (window as unknown as { tauriCalls: Array<{ command: string; args: Record<string, unknown> }> }).tauriCalls.filter(
      (c) => c.command === 'open_plot_window',
    ),
  );
  expect(openCalls).toEqual([
    expect.objectContaining({
      command: 'open_plot_window',
      args: expect.objectContaining({
        label: expect.stringMatching(/^plot-[a-zA-Z0-9_-]{1,59}$/),
        query: expect.stringContaining('gate=ai_singlets'),
      }),
    }),
  ]);
});

test('multi-gate rendering stays visible across tools and supports click-to-select & subset drill-down', async ({
  page,
}) => {
  await page.getByTestId('gate-ai_t_cells').click();
  const overlay = page.getByTestId('primary-plot').locator('.gateOverlay');
  await expect(overlay.locator('[data-sibling-id="ai_b_cells"]')).toHaveCount(1);
  await expect(page.getByTestId('pill-ai_b_cells')).toBeVisible();

  // Sibling gates remain visible while a drawing tool is selected
  await page.keyboard.press('r');
  await expect(page.getByTestId('tool-rectangle')).toHaveClass(/active/);
  await expect(overlay.locator('[data-sibling-id="ai_b_cells"]')).toHaveCount(1);
  await page.keyboard.press('Escape');

  // Single-click sibling gate pill switches selection directly on the plot
  await page.getByTestId('pill-ai_b_cells').click();
  await expect(page.getByTestId('gate-ai_b_cells')).toHaveClass(/active/);

  // Double-clicking a branching gate (T Cells) drills into its subset on child axes (CD4 x CD8)
  const [branchPop] = await Promise.all([
    page.waitForEvent('popup'),
    page.getByTestId('pill-ai_t_cells').dblclick(),
  ]);
  await expect(branchPop.getByTestId('popout-graph-window')).toBeVisible();
  await expect(branchPop.getByLabel('Population', { exact: true })).toHaveValue('ai_cd4_t');
  await expect(branchPop.locator('[data-sibling-id="ai_cd8_t"]')).toHaveCount(1);

  // Double-clicking leaf gate (CD8+) drills strictly into CD8+ subset events
  await expect(branchPop.getByTestId('pill-ai_cd8_t')).toContainText('%');
  const [leafPop] = await Promise.all([
    branchPop.waitForEvent('popup'),
    branchPop.getByTestId('pill-ai_cd8_t').dblclick(),
  ]);
  await expect(leafPop).toHaveURL(/drill=1/);
  await expect(leafPop.getByLabel('Population', { exact: true })).toHaveValue('ai_cd8_t');
  await expect(leafPop.getByTestId('gate-count')).not.toHaveText('0');
  const leafCount = (await leafPop.getByTestId('gate-count').innerText()).replace(/,/g, '');
  await expect(leafPop.locator('canvas')).toHaveAttribute('data-events', leafCount);
  await leafPop.close();
  await branchPop.close();
});

test('supports single-key shortcuts, Space peek, sample flipbook, clickable quadrants, and Cmd+K font preset', async ({
  page,
}) => {
  // Clickable .quad corner badge switches active quadrant immediately
  await page.locator('.primaryPlot .quad.Q2').click();
  await expect(page.getByTestId('gate-ai_cd4_naive')).toHaveClass(/active/);

  // Space peek temporarily hides .gateOverlay
  const overlay = page.getByTestId('primary-plot').locator('.gateOverlay');
  await page.locator('h1').click();
  await page.keyboard.down(' ');
  await expect(overlay).toHaveClass(/peeking/);
  await page.keyboard.up(' ');
  await expect(overlay).not.toHaveClass(/peeking/);

  // Axis swap hotkey X
  const xBefore = await page.getByLabel('X channel').inputValue();
  const yBefore = await page.getByLabel('Y channel').inputValue();
  await page.keyboard.press('x');
  await expect(page.getByLabel('X channel')).toHaveValue(yBefore);
  await expect(page.getByLabel('Y channel')).toHaveValue(xBefore);

  // Sample flipbook ]
  await page.keyboard.press(']');
  await expect(page.getByTestId('sample-1')).toHaveClass(/active/);

  // Zen mode Z and Esc exit
  await page.keyboard.press('z');
  await expect(page.locator('.app')).toHaveClass(/zen/);
  await page.keyboard.press('Escape');
  await expect(page.locator('.app')).not.toHaveClass(/zen/);

  // Cmd+K typography preset switch
  await page.keyboard.press('Meta+k');
  const search = page.getByTestId('command-palette').getByRole('searchbox');
  await search.fill('IBM Plex');
  await search.press('Enter');
  await expect(page.locator('html')).toHaveAttribute('data-font-preset', 'plex');
});

test('supports Notion ELN export modal, live ?embed=notion view, and AI Agent Hub diagnostics & compare', async ({
  page,
}) => {
  // 1. Open Notion modal from Stats & Assays
  await page.getByTestId('tab-stats').click();
  await page.getByTestId('export-notion').click();
  const notionModal = page.getByTestId('notion-modal');
  await expect(notionModal).toBeVisible();
  await expect(notionModal.locator('.notionPreview')).toContainText('# ');
  await expect(notionModal.locator('.notionPreview')).toContainText('## Gating Hierarchy');
  await notionModal.getByTestId('notion-copy-embed').click();
  await notionModal.getByRole('button', { name: 'Close' }).click();
  await expect(notionModal).toHaveCount(0);

  // 2. Open AI Agent Hub from footer bridge button and run diagnostics + cohort comparison
  await page.getByTestId('agent-hub-btn').click();
  const hub = page.getByTestId('agent-hub-modal');
  await expect(hub).toBeVisible();
  await hub.getByTestId('run-panel-diagnostics').click();
  await expect(hub.getByTestId('panel-diagnostics-result')).toContainText('/100');
  await hub.getByTestId('run-cohort-compare').click();
  await expect(hub.getByTestId('cohort-compare-result')).toContainText('Cohort Population Shifts');
  await hub.getByTestId('copy-agent-context').click();
  await hub.getByRole('button', { name: 'Close' }).click();

  // 3. Bio/Cyto Console quick agentic commands
  await page.getByTestId('repl-toggle').click();
  await page.getByTestId('repl-drawer').getByRole('button', { name: 'diagnose_panel' }).click();
  await expect(page.getByTestId('repl-drawer').locator('.answer')).toContainText('diagnose_panel');
  await page.getByTestId('repl-drawer').getByRole('button', { name: 'compare_samples' }).click();
  await expect(page.getByTestId('repl-drawer').locator('.answer')).toContainText('compare_samples');
  await page.getByTestId('repl-toggle').click();

  // 4. Chromeless live ?embed=notion mode
  await page.goto('/?embed=notion&fixture=pbmc&sample=0&gate=ai_t_cells');
  const embed = page.getByTestId('notion-embed-view');
  await expect(embed).toBeVisible();
  await expect(embed.getByTestId('gate-count')).toContainText('%');
  const embedCanvas = embed.locator('canvas');
  await expect(embedCanvas).toHaveCount(1);
  await expect(embedCanvas).toHaveAttribute('data-events', /\d+/);
  await embed.getByLabel('Population', { exact: true }).selectOption('ai_b_cells');
  await expect(embed.getByTestId('gate-count')).toContainText('16.0%');
});

test('workspace launcher: new project, append samples, remove sample, save workspace, and demo cards', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page.getByTestId('gate-count')).toHaveText('1,061');

  const makeFcs = (name: string) =>
    Buffer.from(
      writeFcs({
        version: 'FCS3.1',
        sampleName: name,
        modality: 'conventional',
        eventCount: 40,
        keywords: { $FIL: name },
        channels: [
          {
            index: 1,
            name: 'FSC-A',
            stain: 'FSC-A',
            label: 'FSC-A',
            range: 262144,
            bits: 32,
            amplification: [0, 0],
            gain: 1,
            isScatterOrTime: true,
          },
          {
            index: 2,
            name: 'SSC-A',
            stain: 'SSC-A',
            label: 'SSC-A',
            range: 262144,
            bits: 32,
            amplification: [0, 0],
            gain: 1,
            isScatterOrTime: true,
          },
          {
            index: 3,
            name: 'CD3-A',
            stain: 'CD3',
            label: 'CD3 · CD3-A',
            range: 262144,
            bits: 32,
            amplification: [0, 0],
            gain: 1,
            isScatterOrTime: false,
          },
        ],
        columns: [
          Float32Array.from({ length: 40 }, (_, i) => 50000 + i * 2000),
          Float32Array.from({ length: 40 }, (_, i) => 40000 + i * 1500),
          Float32Array.from({ length: 40 }, (_, i) => 1000 + i * 500),
        ],
      }),
    );

  // 1. Open via top header "Open / New" button -> starts in "replace" mode
  await page.getByTestId('header-open-data').click();
  const modal = page.getByTestId('migration-modal');
  await expect(modal).toBeVisible();
  await expect(modal.getByTestId('import-mode-replace')).toHaveAttribute('aria-selected', 'true');
  await modal.getByTestId('file-input').setInputFiles({
    name: 'DonorA.fcs',
    mimeType: 'application/octet-stream',
    buffer: makeFcs('DonorA.fcs'),
  });
  await expect(modal).toBeHidden();
  await expect(page.getByTestId('fixture-switcher')).toHaveValue('local');
  await expect(page.getByTestId('sample-0')).toContainText('DonorA');

  // 2. Click "+ Add" in Samples header -> opens in "append" mode, restricts picker to FCS/LMD, rejects WSP+FCS, preserves dirty flag on valid append
  await page.getByTestId('add-samples-btn').click();
  await expect(modal).toBeVisible();
  await expect(modal.getByTestId('import-mode-append')).toHaveAttribute('aria-selected', 'true');
  await expect(modal.getByTestId('file-input')).toHaveAttribute('accept', '.fcs,.lmd');

  // Reject WSP + FCS in append mode without wiping DonorA
  await modal.getByTestId('file-input').setInputFiles([
    { name: 'DonorB.fcs', mimeType: 'application/octet-stream', buffer: makeFcs('DonorB.fcs') },
    { name: 'study.wsp', mimeType: 'application/xml', buffer: Buffer.from('<Workspace/>') },
  ]);
  await expect(page.locator('.toast-error')).toContainText(/Add Samples only accepts \.fcs or \.lmd/i);
  await expect(page.getByTestId('sample-0')).toContainText('DonorA');
  await expect(page.getByTestId('sample-1')).toHaveCount(0);

  // Valid FCS append keeps both samples and marks workspace dirty (unsaved dot visible)
  await modal.getByTestId('file-input').setInputFiles({
    name: 'DonorB.fcs',
    mimeType: 'application/octet-stream',
    buffer: makeFcs('DonorB.fcs'),
  });
  await expect(modal).toBeHidden();
  await expect(page.getByTestId('sample-0')).toContainText('DonorA');
  await expect(page.getByTestId('sample-1')).toContainText('DonorB');
  await expect(page.getByTestId('sample-1')).toHaveClass(/active/);
  await expect(page.getByTestId('header-save-workspace').locator('.dirtyDot')).toBeVisible();

  // 3. Remove second sample cleanly
  await page.getByRole('button', { name: 'Remove DonorB' }).click({ force: true });
  await expect(page.getByTestId('sample-1')).toHaveCount(0);
  await expect(page.getByTestId('sample-0')).toContainText('DonorA');

  // 4. Save workspace via top header button
  const download = page.waitForEvent('download');
  await page.getByTestId('header-save-workspace').click();
  const saved = await download;
  expect(saved.suggestedFilename()).toBe('workspace.flowcyto.json');
  expect(await saved.failure()).toBeNull();

  // 5. Switch to a built-in demo directly from the Workspace & Data modal cards
  await page.getByTestId('header-open-data').click();
  await expect(modal).toBeVisible();
  await modal.getByTestId('demo-card-cytof').click();
  await expect(modal).toBeHidden();
  await expect(page.getByTestId('fixture-switcher')).toHaveValue('cytof');

  // 6. Uploading a WSP alone on Demo asks for confirmation before mutating the demo donor
  await page.getByTestId('header-open-data').click();
  await expect(modal).toBeVisible();
  await modal.getByTestId('file-input').setInputFiles({
    name: 'alone.wsp',
    mimeType: 'application/xml',
    buffer: Buffer.from('<Workspace/>'),
  });
  await expect(modal.getByTestId('meta-demo-confirm')).toBeVisible();
  await modal.getByRole('button', { name: 'Cancel' }).click();
  await modal.getByRole('button', { name: 'Close' }).click();

  // 7. Quick Guide modal opens from header "?" button and jumps cleanly to Layout with dynamic histogram titles
  await page.getByTestId('header-guide').click();
  const guide = page.getByTestId('guide-modal');
  await expect(guide).toBeVisible();
  await expect(guide).toContainText('Offline Auto-Gate vs. Connect Your AI Subscription');
  await guide.getByRole('button', { name: /Open Layout/ }).click();
  await expect(guide).toBeHidden();
  await expect(page.getByTestId('export-png')).toBeVisible();
  await expect(page.getByTestId('journal-width')).toBeVisible();

  // 8. High-Dim stale controls warning, marker colorbar, and promoted-cluster embed guard
  await page.getByTestId('header-open-data').click();
  await page.getByTestId('demo-card-pbmc').click();
  await page.getByTestId('tab-highdim').click();
  await expect(page.getByTestId('promote-cluster')).toBeEnabled();
  await page.getByRole('button', { name: 'UMAP' }).click();
  await expect(page.getByTestId('highdim-stale-banner')).toBeVisible();
  await page.getByLabel('Color by').selectOption({ index: 1 });
  await expect(page.getByTestId('marker-colorbar')).toBeVisible();
  await page.getByTestId('promote-cluster').click();
  await page.getByTestId('tab-stats').click();
  await page.getByTestId('export-notion').click();
  const notionModal = page.getByTestId('notion-modal');
  await expect(notionModal.getByTestId('notion-custom-warning')).toBeVisible();
  await expect(notionModal.getByTestId('notion-copy-embed')).toBeDisabled();
  await notionModal.getByRole('button', { name: 'Close' }).click();

  // 9. Dynamic Notion embed -> Open in FlowCyto preserves newly selected population (B Cells)
  await page.goto('/?embed=notion&fixture=pbmc&sample=0&gate=ai_t_cells');
  const embed = page.getByTestId('notion-embed-view');
  await expect(embed).toBeVisible();
  await embed.getByLabel('Population').selectOption('ai_b_cells');
  const openHref = await embed.getByRole('link', { name: 'Open in FlowCyto' }).getAttribute('href');
  expect(openHref).toContain('gate=ai_b_cells');
  expect(openHref).not.toContain('embed=notion');
  await page.goto(openHref!);
  await expect(page.getByTestId('gate-ai_b_cells')).toHaveClass(/active/);
});
