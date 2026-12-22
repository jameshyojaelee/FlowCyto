import { expect, test, type Page } from '@playwright/test';

/** Open Studio as the iOS/iPadOS host does: `__OSI_HOST__` exists before any page script runs. */
async function openHosted(page: Page) {
  await page.context().routeWebSocket('ws://127.0.0.1:47831/**', (socket) => socket.close());
  await page.addInitScript(() => {
    Object.assign(window, {
      __OSI_HOST__: { schemaVersion: 1, platform: 'ios', studioSlug: 'flowcyto', returnToHub() {} },
    });
  });
  await page.goto('/');
  await expect(page.getByTestId('primary-plot')).toBeVisible();
  await expect(page.getByTestId('gate-count')).not.toHaveText('0');
}

test.use({ hasTouch: true, isMobile: true });

for (const [name, width, height] of [
  ['iPhone', 390, 844],
  ['iPhone SE', 375, 667],
  ['iPad portrait', 820, 1180],
  ['iPad landscape', 1180, 820],
] as const) {
  test(`hosted canvas fits ${name} without overflow or overlapping cards`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openHosted(page);
    const layout = await page.evaluate(() => {
      const box = (el: Element) => el.getBoundingClientRect();
      const main = document.querySelector('main')!;
      const cards = [...document.querySelectorAll('.pageTitle, .axisPair, .primaryPlot, .ribbon, .mini')].map(box);
      return {
        mainOverflow: main.scrollWidth - main.clientWidth,
        barRight: Math.max(...[...document.querySelectorAll('.osiMobileBar, .osiMobileBar *, header')].map((e) => box(e).right)),
        headerHeight: box(document.querySelector('header')!).height,
        surfaceHeight: box(document.querySelector('.primaryPlot .surface')!).height,
        overlaps: cards.flatMap((a, i) =>
          cards.slice(i + 1).filter(
            (b) =>
              Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
              Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1,
          ),
        ).length,
      };
    });
    expect(layout.mainOverflow).toBe(0);
    expect(layout.barRight).toBeLessThanOrEqual(width);
    expect(layout.headerHeight).toBeGreaterThanOrEqual(44);
    expect(layout.surfaceHeight).toBeGreaterThanOrEqual(240);
    expect(layout.overlaps).toBe(0);
  });
}

test('hosted iPhone keeps samples in a drawer that opens, dismisses and closes on selection', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openHosted(page);
  const drawer = page.getByTestId('osi-drawer');
  const toggle = page.getByTestId('osi-drawer-toggle');
  await expect(drawer).toBeHidden();

  await toggle.tap();
  await expect(drawer).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await page.getByTestId('osi-drawer-backdrop').tap({ position: { x: 380, y: 400 } });
  await expect(drawer).toBeHidden();

  await toggle.tap();
  await page.getByTestId('sample-1').tap();
  await expect(drawer).toBeHidden();
  await expect(page.locator('h1')).toHaveText('Stimulated Donor 1');
});

test('touch-sized gate handle stays centred on the quadrant crossing', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openHosted(page);
  const offset = await page.locator('.primaryPlot .gateOverlay .handle').first().evaluate((el: HTMLElement) => {
    const handle = el.getBoundingClientRect();
    const plot = el.closest('.gateOverlay')!.getBoundingClientRect();
    const x = plot.left + (parseFloat(el.style.left) / 100) * plot.width;
    const y = plot.bottom - (parseFloat(el.style.bottom) / 100) * plot.height;
    return Math.hypot(handle.left + handle.width / 2 - x, handle.top + handle.height / 2 - y);
  });
  expect(offset).toBeLessThan(1);
});
