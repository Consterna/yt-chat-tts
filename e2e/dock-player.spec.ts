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
    const dockHealthRequests: string[] = [];

    const dockPage = await context.newPage();
    dockPage.on('pageerror', (err) => consoleErrors.push(`dock pageerror: ${err.message}`));
    dockPage.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`dock console: ${msg.text()}`);
    });
    dockPage.on('request', (req) => {
      if (req.url().includes('/api/health')) dockHealthRequests.push(req.url());
    });
    dockPage.on('response', (res) => {
      if (res.status() >= 400) failedResponses.push(`${res.status()} ${res.url()}`);
    });

    // Open /dock first to verify reactive banner appears before /player connects (without /api/health polling)
    await dockPage.goto('/dock');
    await expect(dockPage.locator('#pill-source')).toContainText('mock: connected');
    await expect(dockPage.locator('#player-missing-banner')).toBeVisible();

    // Closed popover toast must be display:none so it never intercepts clicks or exposes an invisible button
    const closedToastDisplay = await dockPage.evaluate(() => {
      const g = globalThis as any;
      const el = g.document.getElementById('toast');
      return el ? g.getComputedStyle(el).display : '';
    });
    expect(closedToastDisplay).toBe('none');

    const playerPage = await context.newPage();
    const playerPlaybackErrors: string[] = [];
    playerPage.on('pageerror', (err) => consoleErrors.push(`player pageerror: ${err.message}`));
    playerPage.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`player console: ${msg.text()}`);
    });
    playerPage.on('websocket', (ws) => {
      ws.on('framesent', (frame) => {
        const text =
          typeof frame.payload === 'string' ? frame.payload : frame.payload.toString('utf8');
        if (text.includes('playback_error')) {
          playerPlaybackErrors.push(text);
        }
      });
    });
    playerPage.on('response', (res) => {
      if (res.status() >= 400) failedResponses.push(`${res.status()} ${res.url()}`);
    });

    await playerPage.goto('/player');
    await expect(playerPage.locator('#player-ws-pill')).toHaveText('Reproductor Conectado');

    // Run axe-core WCAG accessibility scan on both pages
    const dockAxe = await new AxeBuilder({ page: dockPage }).analyze();
    expect(dockAxe.violations).toEqual([]);

    const playerAxe = await new AxeBuilder({ page: playerPage }).analyze();
    expect(playerAxe.violations).toEqual([]);

    // Player banner should hide reactively once /player is connected
    await expect(dockPage.locator('#player-missing-banner')).toBeHidden({ timeout: 6_000 });

    // Wait for mock chat messages to arrive and verify stats increment
    await expect
      .poll(async () => Number(await dockPage.locator('#stat-received').textContent()))
      .toBeGreaterThanOrEqual(2);

    // Test 1-click mute button on feed item
    const firstEnabledMuteBtn = dockPage
      .locator('#feed-list .btn-mute-user:not([disabled])')
      .first();
    await expect(firstEnabledMuteBtn).toBeVisible({ timeout: 6_000 });
    const mutedAuthor = (await firstEnabledMuteBtn.getAttribute('data-author-name')) ?? '';
    expect(mutedAuthor.length).toBeGreaterThan(0);
    const muteBtnForAuthor = dockPage
      .locator(`#feed-list .btn-mute-user[data-author-name="${mutedAuthor.replace(/"/g, '\\"')}"]`)
      .first();
    await muteBtnForAuthor.click();
    await expect(muteBtnForAuthor).toBeDisabled();
    await expect(muteBtnForAuthor).toHaveText('Silenciado');
    await expect(dockPage.locator('#toast-message')).toContainText('silenciado');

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
    await expect(dockPage.locator('#feed-list')).toContainText(xssPayload, { timeout: 10_000 });
    const triggered = await dockPage.evaluate(() =>
      Boolean((globalThis as { __xssTriggered?: boolean }).__xssTriggered),
    );
    expect(triggered).toBe(false);

    // Clear pending queue, trigger active playback, and click Skip — /player must stop cleanly without false playback errors
    await dockPage.locator('#btn-clear').click();
    await expect(dockPage.locator('#queue-count')).toHaveText('0');
    await dockPage
      .locator('#test-text-input')
      .fill(
        'Esta es una prueba suficientemente larga para comprobar que saltar el audio activo no genera errores falsos en el reproductor',
      );
    await dockPage.locator('#btn-test-speech').click();
    await expect(playerPage.locator('#now-playing-card')).toHaveAttribute('data-active', 'true', {
      timeout: 10_000,
    });
    await dockPage.locator('#btn-skip').click();
    await expect(playerPage.locator('#now-playing-card')).toHaveAttribute('data-active', 'false', {
      timeout: 5_000,
    });
    await expect(playerPage.locator('#toast-message')).not.toContainText(
      /decodificar|reproducir|abort/i,
    );
    expect(playerPlaybackErrors).toEqual([]);

    // Expand advanced settings, verify dirtyFields protection against incoming WS config_update, then save settings
    await dockPage.locator('#heading-settings').click();
    await expect(dockPage.locator('#rate-input')).toBeVisible();
    await expect(dockPage.locator('#blocked-users-input')).toHaveValue(
      new RegExp(mutedAuthor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    );

    await dockPage.locator('#blocked-words-input').fill('palabrotas, spamlink');
    const patchRes = await dockPage.request.patch('/api/config', {
      data: { tts: { speakAuthor: false } },
    });
    expect(patchRes.ok()).toBe(true);
    await expect(dockPage.locator('#chk-speak-author')).not.toBeChecked({ timeout: 5_000 });
    // Dirty field must retain typed text despite WS config_update
    await expect(dockPage.locator('#blocked-words-input')).toHaveValue('palabrotas, spamlink');

    // Update volume slider, maxQueue, maxEmojis, and OBS password preservation/clearing
    await dockPage.locator('#volume-input').fill('65');
    await expect(dockPage.locator('#volume-value')).toHaveText('65%');
    await dockPage.locator('#max-queue-input').fill('25');
    await dockPage.locator('#max-emojis-input').fill('4');
    await dockPage.locator('#obs-password-input').fill('secreto-obs-e2e');
    await dockPage.locator('#btn-save-settings').click();
    await expect(dockPage.locator('#toast-message')).toContainText('Configuración guardada');

    await expect(dockPage.locator('#obs-password-input')).toHaveValue('');
    await expect(dockPage.locator('#obs-password-input')).toHaveAttribute(
      'placeholder',
      '•••••••• (guardada)',
    );
    await expect(dockPage.locator('#chk-obs-clear-password')).toBeEnabled();

    const stateWithPwd = await (await dockPage.request.get('/api/state')).json();
    expect(stateWithPwd.hasObsPassword).toBe(true);
    expect('password' in stateWithPwd.config.obs).toBe(false);
    expect(stateWithPwd.config.tts.volume).toBeCloseTo(0.65, 2);
    expect(stateWithPwd.config.tts.maxQueueSize).toBe(25);
    expect(stateWithPwd.config.filters.maxEmojiCount).toBe(4);
    expect(stateWithPwd.config.filters.blockedWords).toEqual(['palabrotas', 'spamlink']);

    // Explicitly clear stored OBS password while verifying streamAudioEnabled and other settings survive partial patches/mutes
    await dockPage.locator('#btn-stream-audio').click();
    await expect(dockPage.locator('#pill-audio-route')).toHaveText('Salida: Directo + Audífonos');

    await dockPage.locator('#chk-obs-clear-password').check();
    await dockPage.locator('#btn-save-settings').click();
    await expect(dockPage.locator('#chk-obs-clear-password')).toBeDisabled();
    await expect(dockPage.locator('#obs-password-input')).toHaveAttribute(
      'placeholder',
      'Opcional',
    );
    await expect(dockPage.locator('#pill-audio-route')).toHaveText('Salida: Directo + Audífonos');

    const stateAfterSave = await (await dockPage.request.get('/api/state')).json();
    expect(stateAfterSave.config.obs.streamAudioEnabled).toBe(true);
    expect(stateAfterSave.config.filters.blockedWords).toEqual(['palabrotas', 'spamlink']);
    expect(stateAfterSave.config.tts.volume).toBeCloseTo(0.65, 2);

    // Disabling TTS must reflect accurately in #pill-tts, then re-enable cleanly
    await dockPage.locator('#chk-tts-enabled').uncheck();
    await dockPage.locator('#btn-save-settings').click();
    await expect(dockPage.locator('#pill-tts')).toHaveText('TTS: Desactivado');
    await dockPage.locator('#chk-tts-enabled').check();
    await dockPage.locator('#btn-save-settings').click();
    await expect(dockPage.locator('#pill-tts')).toHaveText('TTS: Activo');

    // Run another WCAG scan with settings expanded and live feed populated
    const expandedAxe = await new AxeBuilder({ page: dockPage }).analyze();
    expect(expandedAxe.violations).toEqual([]);

    // Check 380px OBS Dock width layout without horizontal overflow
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

    // Closing /player must bring #player-missing-banner back reactively without /api/health polling
    await playerPage.close();
    await expect(dockPage.locator('#player-missing-banner')).toBeVisible({ timeout: 5_000 });
    expect(dockHealthRequests).toEqual([]);

    expect(consoleErrors).toEqual([]);
    expect(failedResponses).toEqual([]);

    await context.close();
  });

  test('toggles #chk-ignore-owner in /dock, protects dirty state, persists across reload, and still allows test speech', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const consoleErrors: string[] = [];
    const failedResponses: string[] = [];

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

    await dockPage.locator('#heading-settings').click();
    const chkIgnoreOwner = dockPage.locator('#chk-ignore-owner');
    await expect(chkIgnoreOwner).toBeVisible();
    await expect(chkIgnoreOwner).not.toBeChecked();

    // Mark #chk-ignore-owner dirty and confirm an external WS snapshot does NOT clobber the unsaved toggle
    await chkIgnoreOwner.check();
    const externalPatch = await dockPage.request.patch('/api/config', {
      data: { tts: { speakAuthor: true } },
    });
    expect(externalPatch.ok()).toBe(true);
    await expect(dockPage.locator('#chk-speak-author')).toBeChecked({ timeout: 5_000 });
    await expect(chkIgnoreOwner).toBeChecked();

    // Save settings and verify backend persistence in /api/state
    await dockPage.locator('#btn-save-settings').click();
    await expect(dockPage.locator('#toast-message')).toContainText('Configuración guardada');

    const stateEnabled = await (await dockPage.request.get('/api/state')).json();
    expect(stateEnabled.config.filters.ignoreOwner).toBe(true);

    // Reload /dock and confirm #chk-ignore-owner stays checked from persisted server state
    await dockPage.reload();
    await expect(dockPage.locator('#pill-source')).toContainText('mock: connected');
    await dockPage.locator('#heading-settings').click();
    await expect(chkIgnoreOwner).toBeChecked();

    // Local "Probar voz" (isOwner: true) must still enqueue/render even when ignoreOwner is enabled
    const ownerTestPhrase = 'Prueba local con ignoreOwner activo';
    await dockPage.locator('#test-text-input').fill(ownerTestPhrase);
    await dockPage.locator('#btn-test-speech').click();
    await expect(dockPage.locator('#feed-list')).toContainText(ownerTestPhrase, {
      timeout: 10_000,
    });

    // Uncheck #chk-ignore-owner, save, reload, and verify it persists back to false
    await chkIgnoreOwner.uncheck();
    await dockPage.locator('#btn-save-settings').click();
    await expect(dockPage.locator('#toast-message')).toContainText('Configuración guardada');

    const stateDisabled = await (await dockPage.request.get('/api/state')).json();
    expect(stateDisabled.config.filters.ignoreOwner).toBe(false);

    await dockPage.reload();
    await expect(dockPage.locator('#pill-source')).toContainText('mock: connected');
    await dockPage.locator('#heading-settings').click();
    await expect(chkIgnoreOwner).not.toBeChecked();

    expect(consoleErrors).toEqual([]);
    expect(failedResponses).toEqual([]);

    await context.close();
  });

  test('verifies P1 daily-use ergonomics: active speaker bar, duplicate /player warning, overlay mode, OBS signal input, localized feed, and same-target reconnect', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const consoleErrors: string[] = [];
    const failedResponses: string[] = [];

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
    await expect(dockPage.locator('#player-missing-banner')).toBeVisible();
    await expect(dockPage.locator('#player-duplicate-banner')).toBeHidden();

    // Open primary /player -> missing banner hides, duplicate banner stays hidden
    const player1 = await context.newPage();
    player1.on('pageerror', (err) => consoleErrors.push(`p1 pageerror: ${err.message}`));
    player1.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`p1 console: ${msg.text()}`);
    });
    await player1.goto('/player');
    await expect(dockPage.locator('#player-missing-banner')).toBeHidden({ timeout: 5_000 });
    await expect(dockPage.locator('#player-duplicate-banner')).toBeHidden();

    // Verify obsSourceVisibleChanged hides and restores #now-playing-card cleanly
    await player1.evaluate(() => {
      (globalThis as any).dispatchEvent(
        new (globalThis as any).CustomEvent('obsSourceVisibleChanged', {
          detail: { visible: false },
        }),
      );
    });
    await expect(player1.locator('#now-playing-card')).toBeHidden();
    await player1.evaluate(() => {
      (globalThis as any).dispatchEvent(
        new (globalThis as any).CustomEvent('obsSourceVisibleChanged', {
          detail: { visible: true },
        }),
      );
    });
    await expect(player1.locator('#now-playing-card')).toBeVisible();

    // Open second /player in OBS ?overlay=1 mode -> duplicate echo warning appears & overlay hides chrome when idle
    const player2 = await context.newPage();
    player2.on('pageerror', (err) => consoleErrors.push(`p2 pageerror: ${err.message}`));
    player2.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`p2 console: ${msg.text()}`);
    });
    await player2.goto('/player?overlay=1');
    await expect(dockPage.locator('#player-duplicate-banner')).toBeVisible({ timeout: 5_000 });
    await expect(dockPage.locator('#player-duplicate-text')).toContainText('2 reproductores');
    await expect(player2.locator('.top-bar')).toBeHidden();

    // Close duplicate /player -> duplicate banner hides reactively
    await player2.close();
    await expect(dockPage.locator('#player-duplicate-banner')).toBeHidden({ timeout: 5_000 });

    // Trigger active speech and confirm #dock-now-playing shows active state and clears cleanly on Skip
    await dockPage.locator('#btn-clear').click();
    await dockPage
      .locator('#test-text-input')
      .fill(
        'Prueba suficientemente larga para verificar la tarjeta leyendo ahora en el dock de control',
      );
    await dockPage.locator('#btn-test-speech').click();
    await expect(dockPage.locator('#dock-now-playing')).toHaveAttribute('data-active', 'true', {
      timeout: 10_000,
    });
    await expect(dockPage.locator('#dock-now-author')).toContainText('Leyendo ahora:');
    await dockPage.locator('#btn-skip').click();
    await expect(dockPage.locator('#dock-now-playing')).toHaveAttribute('data-active', 'false', {
      timeout: 5_000,
    });

    // Feed status tags should be localized to Spanish (e.g. Omitido / Filtrado / En cola / Leído)
    await expect(dockPage.locator('#feed-list .msg-meta').first()).toContainText(
      /Omitido|Filtrado|En cola|Leído/,
    );

    // Clicking "Guardar y Conectar" with the same target & mode must trigger reconnect_source
    await dockPage.locator('#btn-connect').click();
    await expect(dockPage.locator('#toast-message')).toContainText('Reconectando');

    // Configure OBS Signal Source Name in /dock settings and confirm persistence
    await dockPage.locator('#heading-settings').click();
    await expect(dockPage.locator('#obs-signal-name-input')).toBeVisible();
    await dockPage.locator('#obs-signal-name-input').fill('Mi Señal Hotkeys');
    await dockPage.locator('#btn-save-settings').click();
    await expect(dockPage.locator('#toast-message')).toContainText('Configuración guardada');

    const stateAfterSignal = await (await dockPage.request.get('/api/state')).json();
    expect(stateAfterSignal.config.obs.signalInputName).toBe('Mi Señal Hotkeys');

    // WCAG AA check on /dock with active new controls & 380px width overflow check
    const axeRes = await new AxeBuilder({ page: dockPage }).analyze();
    expect(axeRes.violations).toEqual([]);

    await dockPage.setViewportSize({ width: 380, height: 760 });
    const overflow = await dockPage.evaluate(() => ({
      scrollWidth: (globalThis as any).document.documentElement.scrollWidth as number,
      innerWidth: (globalThis as any).innerWidth as number,
    }));
    expect(overflow.scrollWidth).toBeLessThanOrEqual(overflow.innerWidth);

    expect(consoleErrors).toEqual([]);
    expect(failedResponses).toEqual([]);

    await player1.close();
    await context.close();
  });
});
