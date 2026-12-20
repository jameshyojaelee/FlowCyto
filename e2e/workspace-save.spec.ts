import { expect, test, type Page } from '@playwright/test';
import { createEmptyWorkspace } from '@flowcyto/cyto-core';

type SaveWindow = Window & {
  writes: { handle: number; name: string }[];
  picks: number;
  nextDrawing?: string;
  holdNext: boolean;
  finishWrite?: (fail?: boolean) => void;
};

test.beforeEach(async ({ context, page }) => {
  await context.routeWebSocket('ws://127.0.0.1:47831/**', (socket) => socket.close());
  await context.addInitScript((workspace) => {
    // Open two copies with identical workspace IDs and filenames, without running analysis.
    const table = {
      channels: ['Width', 'Height'].map((name, i) => ({
        name, index: i + 1, label: name, stain: '', range: 100, isScatterOrTime: true,
      })),
      columns: [new Float32Array(), new Float32Array()],
      eventCount: 0, modality: 'conventional', keywords: {}, sampleName: 'Drawing',
    };
    const drawing = (name: string) => ({
      fixture: 'local',
      workspace,
      samples: [{ name, raw: table, data: table, role: 'sample', gates: [], qc: { bins: [] } }],
    });
    const state = window as unknown as SaveWindow;
    state.writes = [];
    state.holdNext = true;
    state.picks = 0;
    Object.assign(window, {
      Worker: class {
        onmessage!: (message: { data: unknown }) => void;
        postMessage({ key, id }: { key: string; id: number }) {
          if (key !== 'fixture' && key !== 'migrate') return;
          const result = key === 'fixture'
            ? drawing('A')
            : { study: drawing(state.nextDrawing ?? 'B'), current: 0, warnings: [] };
          queueMicrotask(() => this.onmessage({ data: { id, result: structuredClone(result) } }));
        }
      },
      showSaveFilePicker: async () => {
        const handle = ++state.picks;
        return {
          name: 'drawing.flowcyto.json',
          createWritable: async () => {
            let name: string;
            return {
              async write(blob: Blob) {
                const { provenance } = JSON.parse(await blob.text());
                const studio = provenance.find((entry: { tool: string }) => entry.tool === 'flowcyto.studio.v1');
                name = studio.params.customSampleNames[0];
              },
              async close() {
                if (state.holdNext) {
                  state.holdNext = false;
                  await new Promise<void>((resolve, reject) => {
                    state.finishWrite = (fail) => {
                      delete state.finishWrite;
                      if (fail) reject(Error('Write failed'));
                      else resolve();
                    };
                  });
                }
                state.writes.push({ handle, name });
              },
            };
          },
        };
      },
    });
  }, createEmptyWorkspace('Drawing'));
  await page.goto('/');
  await expect(page.locator('h1')).toHaveText('A');
  await rename(page, 'Blue rectangle');
  await page.getByTestId('header-save-workspace').click();
  await page.waitForFunction(() => !!(window as unknown as SaveWindow).finishWrite);
});

async function rename(page: Page, name: string) {
  await page.getByTestId('header-rename-sample-btn').click();
  const input = page.getByTestId('header-rename-sample-input');
  await input.fill(name);
  await input.press('Enter');
}

async function replace(page: Page, name = 'B') {
  await page.locator('.app').evaluate((app, name) => {
    (window as unknown as SaveWindow).nextDrawing = name;
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['{}'], 'drawing.flowcyto.json'));
    app.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer }));
  }, name);
}

async function finishSave(page: Page) {
  await page.evaluate(() => (window as unknown as SaveWindow).finishWrite!());
  await page.waitForFunction(() => (window as unknown as SaveWindow).writes.length === 1);
}

async function failNextWrite(page: Page) {
  await page.evaluate(() => {
    const picker = Reflect.get(window, 'showSaveFilePicker');
    Object.assign(window, {
      showSaveFilePicker: async () => {
        Object.assign(window, { showSaveFilePicker: picker });
        return {
          name: 'full.flowcyto.json',
          createWritable: async () => new WritableStream({
            write() { throw new DOMException('Disk full', 'QuotaExceededError'); },
          }).getWriter(),
        };
      },
    });
  });
}

test('a failed new file write preserves the error and unsaved changes', async ({ page }) => {
  await finishSave(page);
  await rename(page, 'Orange circle');
  await failNextWrite(page);
  const downloads: string[] = [];
  page.on('download', (file) => downloads.push(file.suggestedFilename()));
  await page.getByTestId('sidebar-save-as').click();
  await expect(page.locator('.toastText')).toContainText('Disk full');
  await expect(page.getByTestId('header-save-workspace')).toHaveAccessibleName('Save workspace (unsaved changes)');
  expect(downloads).toEqual([]);
  await checkNextSave(page, 1);
});

test('a download request is not confirmation of a file write', async ({ page }) => {
  await finishSave(page);
  await rename(page, 'Orange circle');
  await page.evaluate(() => { Object.assign(window, { showSaveFilePicker: undefined }); });
  const download = page.waitForEvent('download');
  await page.getByTestId('sidebar-save-as').click();
  expect((await download).suggestedFilename()).toBe('drawing.flowcyto.json');
  await expect(page.locator('.toastText')).toContainText('Download requested');
  await checkNextSave(page, 1);
});

async function checkNextSave(page: Page, handle: number) {
  const save = page.getByTestId('header-save-workspace');
  await expect(save).toHaveAccessibleName('Save workspace (unsaved changes)');
  await page.keyboard.press('Control+s');
  await expect(save).toHaveAccessibleName('Save workspace');
  expect(await page.evaluate(() => (window as unknown as SaveWindow).writes)).toEqual([
    { handle: 1, name: 'Blue rectangle' },
    { handle, name: 'Orange circle' },
  ]);
}

test('a late Save As cannot redirect Save in a replacement workspace', async ({ page }) => {
  await replace(page);
  await expect(page.locator('h1')).toHaveText('B');
  await finishSave(page);
  await rename(page, 'Orange circle');
  await checkNextSave(page, 2);
});

test('replacing a workspace in a pop-out detaches the main window’s file', async ({ page }) => {
  await finishSave(page);
  await expect(page.getByTestId('sidebar-saved-location')).toBeVisible();
  const [child] = await Promise.all([page.waitForEvent('popup'), page.getByTestId('popout-primary').click()]);
  await replace(child);
  await expect(page.locator('h1')).toHaveText('B');
  const notice = await page.locator('.toastText').allTextContents();
  await rename(page, 'Orange circle');
  await checkNextSave(page, 2);
  expect(notice.join('')).not.toContain('Saved drawing.flowcyto.json');
});

test('a failed in-place write cannot reopen Save As for the old workspace', async ({ page }) => {
  await finishSave(page);
  await expect(page.getByTestId('sidebar-saved-location')).toBeVisible();
  await page.evaluate(() => { (window as unknown as SaveWindow).holdNext = true; });
  await page.getByTestId('sidebar-save').click();
  await page.waitForFunction(() => !!(window as unknown as SaveWindow).finishWrite);
  await replace(page);
  await expect(page.locator('h1')).toHaveText('B');
  await page.evaluate(() => (window as unknown as SaveWindow).finishWrite!(true));
  await rename(page, 'Orange circle');
  expect(await page.evaluate(() => (window as unknown as SaveWindow).picks)).toBe(1);
  await checkNextSave(page, 2);
});

test('edits during a save stay dirty and keep the chosen file', async ({ page }) => {
  await rename(page, 'Orange circle');
  await finishSave(page);
  await expect(page.getByTestId('sidebar-saved-location')).toBeVisible();
  await checkNextSave(page, 1);
});

test('a winning peer replacement keeps the conflict warning on the incoming document', async ({ page }) => {
  await finishSave(page);
  await expect(page.getByTestId('sidebar-saved-location')).toBeVisible();
  await page.evaluate(() => {
    const current = JSON.parse(localStorage.getItem('flowcyto:live-state-snapshot')!);
    const peer = new BroadcastChannel('flowcyto-sync-v1');
    // A peer reopens the same data and wins the tie at the current revision.
    peer.postMessage({
      ...current, senderId: current.senderId + '-peer', documentId: 'reopened',
      sampleNames: ['Green square'], customNames: ['Green square'],
    });
    peer.close();
  });
  await expect(page.locator('h1')).toHaveText('Green square');
  await expect(page.locator('.toastText')).toContainText('superseded');
  await expect(page.getByTestId('sidebar-saved-location')).toBeHidden();
});

async function blockTransfers(child: Page) {
  const originalPost = await child.evaluateHandle(() => {
    document.title = 'Waiting for transfer';
    const post = BroadcastChannel.prototype.postMessage;
    BroadcastChannel.prototype.postMessage = function (message) {
      if (message.provide) document.title = 'Transfer interrupted';
      else post.call(this, message);
    };
    return post;
  });
  return () => child.evaluate((post) => { BroadcastChannel.prototype.postMessage = post; }, originalPost);
}

async function interruptTransfer(page: Page, { edited = true, close = false } = {}) {
  await finishSave(page);
  await expect(page.getByTestId('sidebar-saved-location')).toBeVisible();
  const [child] = await Promise.all([page.waitForEvent('popup'), page.getByTestId('popout-primary').click()]);
  await expect(child.getByTestId('popout-graph-window')).toBeVisible();
  if (edited) await rename(page, 'Purple triangle');
  await page.clock.install();
  const restore = await blockTransfers(child);
  await replace(child);
  await expect(child).toHaveTitle('Transfer interrupted');
  if (close) await child.close();
  await page.clock.fastForward(11_000);
  await expect(page.getByRole('alert')).toContainText('original workspace');
  if (!close) await restore();
  return child;
}

test('a lost pop-out transfer lets the user recover edits in a separate copy', async ({ page }) => {
  await interruptTransfer(page, { close: true });
  const copy = page.getByRole('button', { name: 'Save a copy' });
  await expect(copy).toBeVisible();
  await failNextWrite(page);
  await copy.click();
  await expect(page.getByRole('status')).toContainText('Disk full');
  await page.evaluate(() => {
    const picker = Reflect.get(window, 'showSaveFilePicker');
    Object.assign(window, { showSaveFilePicker: undefined });
    HTMLAnchorElement.prototype.click = () => {
      // The browser can block the download without reporting back to the page.
      Object.assign(window, { showSaveFilePicker: picker });
    };
  });
  await copy.click();
  await expect(page.getByRole('status')).toContainText('Download requested');
  await copy.click();
  await expect(page.getByRole('status')).toContainText('drawing.flowcyto.json');
  expect(await page.evaluate(() => (window as unknown as SaveWindow).writes)).toEqual([
    { handle: 1, name: 'Blue rectangle' },
    { handle: 2, name: 'Purple triangle' },
  ]);
});

test('a later pop-out update cannot dismiss recovery before the user saves a copy', async ({ page }) => {
  const child = await interruptTransfer(page);
  const copy = page.getByRole('button', { name: 'Save a copy' });
  await expect(copy).toBeEnabled();
  await page.evaluate(() => {
    const observer = new BroadcastChannel('flowcyto-sync-v1');
    observer.onmessage = ({ data }) => {
      if (data.sampleNames?.[0] !== 'C') return;
      document.title = 'Replacement delivered';
      observer.close();
    };
  });
  await replace(child);
  await expect(page.getByRole('alert')).toContainText('Another window sent an update');
  await replace(child, 'C');
  await expect(page).toHaveTitle('Replacement delivered');
  await expect(copy).toBeEnabled();
  await copy.click();
  await expect(page.getByRole('status')).toContainText('drawing.flowcyto.json');
  expect(await page.evaluate(() => (window as unknown as SaveWindow).writes)).toEqual([
    { handle: 1, name: 'Blue rectangle' },
    { handle: 2, name: 'Purple triangle' },
  ]);
  await page.getByRole('button', { name: 'Switch to updated workspace' }).click();
  await expect(page.locator('h1')).toHaveText('C');
  await expect(page.getByTestId('sidebar-saved-location')).toHaveCount(0);
  await rename(page, 'Orange circle');
  await page.getByTestId('header-save-workspace').click();
  await expect(page.getByTestId('header-save-workspace')).toHaveAccessibleName('Save workspace');
  expect(await page.evaluate(() => (window as unknown as SaveWindow).writes.at(-1))).toEqual({
    handle: 3, name: 'Orange circle',
  });
});

test('a failed recovery write can be retried after the other window reconnects', async ({ page }) => {
  const child = await interruptTransfer(page);
  const copy = page.getByRole('button', { name: 'Save a copy' });
  const resume = page.getByRole('button', { name: 'Switch to updated workspace' });
  await page.evaluate(() => { (window as unknown as SaveWindow).holdNext = true; });
  await copy.click();
  await page.waitForFunction(() => !!(window as unknown as SaveWindow).finishWrite);
  await replace(child);
  await expect(resume).toBeDisabled();
  await page.evaluate(() => (window as unknown as SaveWindow).finishWrite!(true));
  await expect(page.getByRole('status')).toContainText('Write failed');
  await copy.click();
  await expect(page.getByRole('status')).toContainText('drawing.flowcyto.json');
  expect(await page.evaluate(() => (window as unknown as SaveWindow).writes.at(-1))).toEqual({
    handle: 3, name: 'Purple triangle',
  });
});

test('a clean window can accept a new transfer after an interrupted one', async ({ page }) => {
  const child = await interruptTransfer(page, { edited: false });
  await expect(page.getByRole('button', { name: 'Save a copy' })).toHaveCount(0);
  await replace(child);
  await expect(page.locator('h1')).toHaveText('B');
  await expect(page.getByRole('alert')).toHaveCount(0);
});

async function startBlockedRetry(page: Page) {
  const child = await interruptTransfer(page);
  const restore = await blockTransfers(child);
  await replace(child, 'C');
  const resume = page.getByRole('button', { name: 'Switch to updated workspace' });
  await expect(resume).toBeEnabled();
  await resume.click();
  await expect(child).toHaveTitle('Transfer interrupted');
  await expect(page.getByRole('button', { name: 'Save a copy' })).toBeDisabled();
  return { child, restore };
}

test('a failed retry keeps the unsaved edits available for a copy and another retry', async ({ page }) => {
  const { restore } = await startBlockedRetry(page);
  await page.clock.fastForward(11_000);
  const copy = page.getByRole('button', { name: 'Save a copy' });
  await expect(copy).toBeEnabled();
  await expect(page.getByRole('alert')).toContainText('Could not load the update');
  await copy.click();
  await expect(page.getByRole('status')).toContainText('drawing.flowcyto.json');
  expect(await page.evaluate(() => (window as unknown as SaveWindow).writes)).toEqual([
    { handle: 1, name: 'Blue rectangle' },
    { handle: 2, name: 'Purple triangle' },
  ]);
  await restore();
  await page.getByRole('button', { name: 'Switch to updated workspace' }).click();
  await expect(page.locator('h1')).toHaveText('C');
});

test('a newer transfer can finish while a retry is waiting for data', async ({ page }) => {
  const { child, restore } = await startBlockedRetry(page);
  await restore();
  await replace(child, 'D');
  await expect(page.locator('h1')).toHaveText('D');
  await page.clock.fastForward(11_000);
  await expect(page.locator('h1')).toHaveText('D');
  await expect(page.getByRole('alert')).toHaveCount(0);
});
