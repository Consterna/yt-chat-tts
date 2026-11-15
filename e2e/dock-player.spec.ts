import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';

test.use({
  launchOptions: {
    args: ['--autoplay-policy=no-user-gesture-required'],
  },
});

test.describe('YT Chat TTS Dock & Player E2E', () => {
  test('renders dock and player cleanly, enforces WCAG AA, streams mock chat, and toggles OBS controls', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const consoleErrors: string[] = [];
    const failedResponses: string[] = [];

    const playerPage = await context.newPage();
    playerPage.on('pageerror', (err) => consoleErrors.push(`player pageerror: ${err.message}`));
    playerPage.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`player console: ${msg.text()}`);
    });
    playerPage.on('response', (res) => {
      if (res.status() >= 400) failedResponses.push(`${res.status()} ${res.url()}`);
    });

    await playerPage.goto('/player');
    await expect(playerPage.locator('#player-ws-pill')).toHaveText('Reproductor Conectado');

    const dockPage = await context.newPage();
    dockPage.on('pageerror', (err) => consoleErrors.push(`dock pageerror: ${err.message}`));
    dockPage.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`dock console: ${msg.text()}`);
    });
    dockPage.on('response', (res) => {
      if (res.status() >= 400) failedResponses.push(`${res.status()} ${res.url()}`);
    });

    await dockPage.goto('/dock');
    await expect(dockPage.locator('#pill-source')).toContainText('mock: connected');

    // Run axe-core WCAG accessibility scan on both pages
    const dockAxe = await new AxeBuilder({ page: dockPage }).analyze();
    expect(dockAxe.violations).toEqual([]);

    const playerAxe = await new AxeBuilder({ page: playerPage }).analyze();
    expect(playerAxe.violations).toEqual([]);

    // Player banner should stay hidden once /player is connected
    await expect(dockPage.locator('#player-missing-banner')).toBeHidden({ timeout: 6_000 });

    // Wait for mock chat messages to arrive and verify stats increment
    await expect
      .poll(async () => Number(await dockPage.locator('#stat-received').textContent()))
      .toBeGreaterThanOrEqual(2);

    // Toggle pause / resume from dock
    const btnPause = dockPage.locator('#btn-pause');
    await btnPause.click();
    await expect(btnPause).toHaveAttribute('aria-pressed', 'true');
    await expect(dockPage.locator('#pill-tts')).toHaveText('TTS: Pausado');
    await btnPause.click();
    await expect(btnPause).toHaveAttribute('aria-pressed', 'false');

    // Toggle OBS stream audio routing and confirm sync on both /dock and /player
    await dockPage.locator('#btn-stream-audio').click();
    await expect(dockPage.locator('#pill-audio-route')).toHaveText('Salida: Directo + Audífonos');
    await expect(playerPage.locator('#player-route-pill')).toHaveText('Directo + Audífonos');
    await dockPage.locator('#btn-stream-audio').click();
    await expect(playerPage.locator('#player-route-pill')).toHaveText('Solo Audífonos');

    // Verify XSS payload renders safely as literal text without executing
    const xssPayload = '<img src=x onerror="window.__xssTriggered=true">';
    await dockPage.locator('#test-text-input').fill(xssPayload);
    await dockPage.locator('#btn-test-speech').click();
    await expect(dockPage.locator('#feed-list')).toContainText(xssPayload, { timeout: 6_000 });
    const triggered = await dockPage.evaluate(() =>
      Boolean((globalThis as { __xssTriggered?: boolean }).__xssTriggered),
    );
    expect(triggered).toBe(false);

    // Expand advanced settings, save settings (verifying valid patterns), and check 380px OBS Dock width
    await dockPage.locator('#heading-settings').click();
    await expect(dockPage.locator('#rate-input')).toBeVisible();
    await dockPage.locator('#btn-save-settings').click();
    await expect(dockPage.locator('#toast-message')).toContainText('Configuración guardada');

    await dockPage.setViewportSize({ width: 380, height: 760 });
    const dockOverflow = await dockPage.evaluate(() => {
      const g = globalThis as any;
      return {
        scrollWidth: g.document.documentElement.scrollWidth as number,
        innerWidth: g.innerWidth as number,
        queueRect: g.document.getElementById('heading-queue')?.getBoundingClientRect().toJSON(),
        feedRect: g.document.getElementById('heading-feed')?.getBoundingClientRect().toJSON(),
      };
    });
    expect(dockOverflow.scrollWidth).toBeLessThanOrEqual(dockOverflow.innerWidth);
    expect((dockOverflow.feedRect as { y: number }).y).toBeGreaterThan(
      (dockOverflow.queueRect as { y: number }).y,
    );

    expect(consoleErrors).toEqual([]);
    expect(failedResponses).toEqual([]);

    await context.close();
  });
});
