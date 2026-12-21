import { expect, test, type Page, type WebSocketRoute } from '@playwright/test';
import { createEmptyWorkspace } from '@flowcyto/cyto-core';

type TestWindow = Window & { holdValidation?: boolean; finishValidation?: () => void };

function item(id: string) {
  return { id, name: id, parentId: null, type: 'range', xChannel: 'Width', min: 0, max: 1 };
}

function send(socket: WebSocketRoute, type: string, sampleName: string, edit: object) {
  socket.send(JSON.stringify({ type, payload: { sampleName, ...edit } }));
}

async function openEditor(page: Page) {
  let socket!: WebSocketRoute;
  await page.route(/^https?:\/\/(?!127\.0\.0\.1:)/, (route) => route.abort());
  await page.routeWebSocket('ws://127.0.0.1:47831/**', (route) => {
    socket = route;
  });
  await page.addInitScript(({ workspace, existing }) => {
    const state = window as TestWindow;
    const samples = ['Drawing A', 'Drawing B'].map((name, index) => {
      const data = {
        channels: ['Width', 'Height'].map((name, i) => ({
          name,
          index: i + 1,
          label: name,
          stain: '',
          range: 100,
          isScatterOrTime: true,
        })),
        columns: [new Float32Array(), new Float32Array()],
        eventCount: 0,
        modality: 'conventional',
        keywords: {},
        sampleName: name,
      };
      return { name, data, raw: data, role: 'sample', gates: index ? [existing] : [], qc: { bins: [] } };
    });
    // Exercise the real editor and transfer handling with synthetic data and validation replies.
    window.Worker = class {
      onmessage!: (message: { data: unknown }) => void;
      postMessage({ key, id }: { key: string; id: number }) {
        const reply = (result: unknown) => queueMicrotask(() => this.onmessage({ data: { id, result } }));
        if (key === 'fixture') reply({ fixture: 'local', workspace, samples });
        if (key === 'validate') {
          if (state.holdValidation) {
            state.finishValidation = () => {
              delete state.finishValidation;
              reply(undefined);
            };
          } else reply(undefined);
        }
      }
    } as unknown as typeof Worker;
  }, { workspace: createEmptyWorkspace('Drawings'), existing: item('existing') });
  await page.goto('/');
  await expect(page.locator('h1')).toHaveText('Drawing A');
  await expect.poll(() => !!socket).toBe(true);
  return socket;
}

async function peerSnapshot(page: Page, phase: 'hold' | 'resume') {
  await page.evaluate((phase) => {
    const current = JSON.parse(localStorage.getItem('flowcyto:live-state-snapshot')!);
    const peer = new BroadcastChannel('flowcyto-sync-v1');
    // Begin a transfer for a dataset no peer provides. Resume with a newer snapshot of the
    // existing document to verify its original history without replacing its contents.
    peer.postMessage({
      ...current,
      senderId: current.senderId + '-peer',
      dataset: phase === 'hold' ? 'pending-drawing' : current.dataset,
      rev: current.rev + (phase === 'hold' ? 1 : 2),
    });
    peer.close();
  }, phase);
}

async function createRedoBranch(page: Page, socket: WebSocketRoute) {
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  const redo = page.getByRole('button', { name: 'Redo', exact: true });
  send(socket, 'workspace:update', 'Drawing A', { gate: item('first') });
  await expect(page.getByTestId('gate-first')).toBeVisible();
  send(socket, 'workspace:update', 'Drawing A', { gate: item('second') });
  await expect(page.getByTestId('gate-second')).toBeVisible();
  await undo.click();
  await expect(page.getByTestId('gate-second')).toHaveCount(0);
  await expect(redo).toBeEnabled();
  return { undo, redo };
}

const scenarios = [
  { name: 'an edit during a transfer', type: 'gates:sync', late: false, recovery: false },
  { name: 'an edit when a transfer starts during validation', type: 'workspace:update', late: true, recovery: false },
  { name: 'a removal during recovery', type: 'gate:remove', late: false, recovery: true },
];

for (const { name, type, late, recovery } of scenarios) {
  test(`${name} preserves selection, Undo and Redo`, async ({ page }) => {
    const socket = await openEditor(page);
    const { undo, redo } = await createRedoBranch(page, socket);
    await page.getByTestId('gate-first').click();
    await page.getByTestId('tab-layout').click();

    const edit = type === 'gate:remove' ? { gateId: 'existing' } : { gates: [item('refused')] };
    if (late) {
      await page.evaluate(() => {
        (window as TestWindow).holdValidation = true;
      });
      send(socket, type, 'Drawing B', edit);
      await page.waitForFunction(() => !!(window as TestWindow).finishValidation);
    }
    if (recovery) await page.clock.install();
    await peerSnapshot(page, 'hold');
    await expect(page.getByLabel('Computing', { exact: true })).toBeVisible();
    if (recovery) {
      await page.clock.fastForward(10_001);
      await expect(page.getByRole('alert')).toContainText('original workspace');
    }
    if (late) await page.evaluate(() => (window as TestWindow).finishValidation!());
    else send(socket, type, 'Drawing B', edit);
    await expect.soft(page.getByRole('alert')).toContainText('could not apply the bridge edit', { timeout: 1200 });

    await peerSnapshot(page, 'resume');
    if (recovery) await page.getByRole('button', { name: 'Switch to updated workspace' }).click();
    await expect(page.getByLabel('Computing', { exact: true })).toBeHidden();
    await expect.soft(page.getByTestId('sample-0')).toHaveAttribute('aria-current', 'true', { timeout: 1200 });
    await expect.soft(page.getByTestId('gate-first')).toHaveAttribute('aria-current', 'true', { timeout: 1200 });
    await expect.soft(page.getByTestId('tab-layout')).toHaveAttribute('aria-current', 'page', { timeout: 1200 });

    await page.getByTestId('tab-canvas').click();
    await page.getByTestId('sample-0').click();
    await expect.soft(redo).toBeEnabled({ timeout: 1200 });
    if (await redo.isEnabled()) {
      await redo.click();
      await expect(page.getByTestId('gate-second')).toBeVisible();
      await undo.click();
      await expect(page.getByTestId('gate-second')).toHaveCount(0);
    }
    await undo.click();
    await expect(page.getByTestId('gate-first')).toHaveCount(0);
    await expect(undo).toBeDisabled();

    await page.getByTestId('sample-1').click();
    await expect(page.getByTestId('gate-existing')).toBeVisible();
    await expect(page.getByTestId('gate-refused')).toHaveCount(0);
  });
}

for (const { target, sampleName, type, edit } of [
  { target: 'the open drawing', sampleName: 'Drawing A', type: 'gate:remove', edit: { gateId: 'second' } },
  { target: 'another drawing', sampleName: 'Drawing B', type: 'gate:remove', edit: { gateIds: ['second', 'never-added'] } },
  { target: 'the same drawing', sampleName: 'Drawing A', type: 'gates:sync', edit: { gates: [item('first')] } },
  { target: 'the current item', sampleName: 'Drawing A', type: 'workspace:update', edit: { gate: item('first') } },
]) {
  test(`a redundant ${type} for ${target} preserves selection, Undo and Redo`, async ({ page }) => {
    const socket = await openEditor(page);
    const { undo, redo } = await createRedoBranch(page, socket);
    await page.getByTestId('gate-first').click();
    await page.getByTestId('tab-layout').click();

    send(socket, type, sampleName, edit);
    // Messages run in order, so this rejected one shows that the preceding edit has been handled.
    send(socket, 'gates:sync', sampleName, { gates: 'invalid' });
    await expect(page.getByRole('alert')).toContainText('Invalid bridge gates');

    await expect.soft(page.getByTestId('sample-0')).toHaveAttribute('aria-current', 'true', { timeout: 1200 });
    await expect.soft(page.getByTestId('gate-first')).toHaveAttribute('aria-current', 'true', { timeout: 1200 });
    await expect.soft(page.getByTestId('tab-layout')).toHaveAttribute('aria-current', 'page', { timeout: 1200 });
    await page.getByTestId('tab-canvas').click();
    await page.getByTestId('sample-0').click();
    await expect(redo).toBeEnabled({ timeout: 1200 });
    await redo.click();
    await expect(page.getByTestId('gate-second')).toBeVisible();
    await undo.click();
    await expect(page.getByTestId('gate-second')).toHaveCount(0);
    await undo.click();
    await expect(page.getByTestId('gate-first')).toHaveCount(0);
    await expect(undo).toBeDisabled();
  });
}

test('an accepted bridge removal switches to the target and can be undone and redone', async ({ page }) => {
  const socket = await openEditor(page);
  const { undo, redo } = await createRedoBranch(page, socket);
  await page.getByTestId('tab-layout').click();
  send(socket, 'gate:remove', 'Drawing B', { gateId: 'existing' });
  await expect(page.locator('h1')).toHaveText('Drawing B');
  await expect(page.getByTestId('tab-canvas')).toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('gate-existing')).toHaveCount(0);
  await expect(redo).toBeDisabled();
  await undo.click();
  await expect(page.getByTestId('gate-existing')).toBeVisible();
  await redo.click();
  await expect(page.getByTestId('gate-existing')).toHaveCount(0);
  await page.getByTestId('sample-0').click();
  await expect(page.getByTestId('gate-first')).toBeVisible();
  await expect(page.getByTestId('gate-second')).toHaveCount(0);
});
