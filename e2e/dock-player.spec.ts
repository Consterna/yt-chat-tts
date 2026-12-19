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

  test('enforces transparent OBS overlay without toast leaks, guards localStorage errors, hides local_tester mute, preserves dirty blockedUsers on mute, accepts integer cooldowns, and handles WS fallback/reconnect cleanly', async ({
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

    // Simulate restricted embedded CEF profile where window.localStorage throws SecurityError
    const overlayPage = await context.newPage();
    await overlayPage.addInitScript(() => {
      Object.defineProperty(globalThis, 'localStorage', {
        get() {
          throw new DOMException('Storage blocked', 'SecurityError');
        },
        configurable: true,
      });
    });
    overlayPage.on('pageerror', (err) => consoleErrors.push(`overlay pageerror: ${err.message}`));
    overlayPage.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(`overlay console: ${msg.text()}`);
    });
    overlayPage.on('response', (res) => {
      if (res.status() >= 400) failedResponses.push(`${res.status()} ${res.url()}`);
    });

    await dockPage.goto('/dock');
    await expect(dockPage.locator('#pill-source')).toContainText('mock: connected');

    await overlayPage.goto('/player?overlay=1');
    await expect(overlayPage.locator('#player-ws-pill')).toHaveText('Reproductor Conectado');

    // Both <html> and <body> must be genuinely transparent for OBS Browser Source compositing
    const bgColors = await overlayPage.evaluate(() => ({
      htmlBg: (globalThis as any).getComputedStyle((globalThis as any).document.documentElement)
        .backgroundColor as string,
      bodyBg: (globalThis as any).getComputedStyle((globalThis as any).document.body)
        .backgroundColor as string,
    }));
    expect(bgColors.htmlBg).toBe('rgba(0, 0, 0, 0)');
    expect(bgColors.bodyBg).toBe('rgba(0, 0, 0, 0)');

    const overlayAxe = await new AxeBuilder({ page: overlayPage }).analyze();
    expect(overlayAxe.violations).toEqual([]);

    // Trigger server-wide operational toast and verify ?overlay=1 never leaks it onto stream
    await dockPage.locator('#btn-stream-audio').click();
    await expect(dockPage.locator('#toast-message')).toContainText(/Preferencia guardada|OBS/);
    const overlayToastDisplay = await overlayPage.evaluate(() => {
      const g = globalThis as any;
      const el = g.document.getElementById('toast');
      return {
        display: el ? (g.getComputedStyle(el).display as string) : '',
        open: el ? Boolean(el.matches(':popover-open')) : false,
      };
    });
    expect(overlayToastDisplay.display).toBe('none');
    expect(overlayToastDisplay.open).toBe(false);
    // Toggle back to Solo Audífonos
    await dockPage.locator('#btn-stream-audio').click();

    // Local test speech must NOT render a "Silenciar" button in #feed-list or #dock-now-playing
    await dockPage.locator('#btn-clear').click();
    await dockPage.locator('#test-text-input').fill('Prueba sin boton silenciar en historial');
    await dockPage.locator('#btn-test-speech').click();
    await expect(dockPage.locator('#feed-list')).toContainText(
      'Prueba sin boton silenciar en historial',
      { timeout: 10_000 },
    );
    await expect(
      dockPage.locator('#feed-list .btn-mute-user[data-author-id="local_tester"]'),
    ).toHaveCount(0);

    // Wait for a real mock chat message so we can test dirty #blocked-users-input + 1-click mute + integer cooldown
    const firstMuteBtn = dockPage.locator('#feed-list .btn-mute-user:not([disabled])').first();
    await expect(firstMuteBtn).toBeVisible({ timeout: 8_000 });
    const targetAuthor = (await firstMuteBtn.getAttribute('data-author-name')) ?? '';
    expect(targetAuthor.length).toBeGreaterThan(0);

    await dockPage.locator('#heading-settings').click();
    const prevBlockedValue = await dockPage.locator('#blocked-users-input').inputValue();
    await dockPage.locator('#blocked-users-input').fill(`${prevBlockedValue}, ManualDirtyUser`);
    await dockPage.locator('#cooldown-input').fill('250');

    // Click 1-click mute while #blocked-users-input is dirty, then save settings: BOTH must persist
    await dockPage
      .locator(`#feed-list .btn-mute-user[data-author-name="${targetAuthor.replace(/"/g, '\\"')}"]`)
      .first()
      .click();
    await dockPage.locator('#btn-save-settings').click();
    await expect(dockPage.locator('#toast-message')).toContainText('Configuración guardada');

    const savedState = await (await dockPage.request.get('/api/state')).json();
    expect(savedState.config.filters.cooldownMs).toBe(250);
    expect(savedState.config.filters.blockedUsers).toContain('ManualDirtyUser');
    expect(savedState.config.filters.blockedUsers).toContain(targetAuthor);

    // Simulate WS disconnect on /dock and verify HTTP fallback rollback on 500 + success on 200
    const httpDock = await context.newPage();
    httpDock.on('pageerror', (err) => consoleErrors.push(`httpDock pageerror: ${err.message}`));
    // Block WebSocket upgrade so httpDock exercises the HTTP control fallback path cleanly
    await httpDock.routeWebSocket('**/ws**', (ws) => {
      ws.close();
    });
    let httpMuteFailOnce = true;
    await httpDock.route('**/api/control/mute_user', async (route) => {
      if (httpMuteFailOnce) {
        httpMuteFailOnce = false;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Error simulado HTTP mute' }),
        });
      } else {
        await route.continue();
      }
    });
    await httpDock.goto('/dock');
    await expect(httpDock.locator('#pill-source')).toContainText(/Reconectando|Error/);
    // Inject a synthetic feed card matching the DOM structure to test rollback + retry over HTTP fallback
    await httpDock.evaluate(() => {
      const g = globalThis as any;
      const btn = g.document.getElementById('btn-mute-current');
      if (btn) {
        btn.classList.remove('hidden');
        btn.dataset.authorName = 'HttpFallbackUser';
        btn.dataset.authorId = 'UC_HTTP_1';
        btn.disabled = false;
        btn.textContent = 'Silenciar';
      }
    });
    // First click hits 500 -> rolls back to enabled "Silenciar"
    await httpDock.locator('#btn-mute-current').click();
    await expect(httpDock.locator('#toast-message')).toContainText('Error simulado HTTP mute');
    await expect(httpDock.locator('#btn-mute-current')).toBeEnabled();
    await expect(httpDock.locator('#btn-mute-current')).toHaveText('Silenciar');
    // Second click succeeds over HTTP -> marks "Silenciado" and persists on server
    await httpDock.locator('#btn-mute-current').click();
    await expect(httpDock.locator('#btn-mute-current')).toBeDisabled();
    await expect(httpDock.locator('#btn-mute-current')).toHaveText('Silenciado');
    const stateAfterHttpMute = await (await dockPage.request.get('/api/state')).json();
    expect(stateAfterHttpMute.config.filters.blockedUsers).toContain('HttpFallbackUser');

    // Verify /player buffers playback_ended across transient WS drop without replaying the finished speech
    const reconnectPlayer = await context.newPage();
    reconnectPlayer.on('pageerror', (err) =>
      consoleErrors.push(`reconnectPlayer pageerror: ${err.message}`),
    );
    const serverSockets: Array<{ close: () => void }> = [];
    const sentFrames: string[] = [];
    await reconnectPlayer.routeWebSocket('**/ws**', (ws) => {
      const server = ws.connectToServer();
      serverSockets.push(ws);
      ws.onMessage((msg) => {
        const text = typeof msg === 'string' ? msg : msg.toString('utf8');
        sentFrames.push(text);
        server.send(msg);
      });
      server.onMessage((msg) => {
        ws.send(msg);
      });
    });
    await reconnectPlayer.goto('/player');
    await expect(reconnectPlayer.locator('#player-ws-pill')).toHaveText('Reproductor Conectado');
    // Close overlayPage so reconnectPlayer is the sole player
    await overlayPage.close();

    // Pause audio playback locally, trigger a test speech, drop WS, dispatch 'ended' while offline, then let WS reconnect
    await dockPage.locator('#btn-clear').click();
    await dockPage.locator('#test-text-input').fill('Prueba reconexion sin eco ni repeticion');
    await dockPage.locator('#btn-test-speech').click();
    await expect(reconnectPlayer.locator('#now-playing-card')).toHaveAttribute(
      'data-active',
      'true',
      { timeout: 10_000 },
    );

    const finishedSrc = await reconnectPlayer.evaluate(() => {
      const g = globalThis as any;
      const audio = g.document.getElementById('tts-audio');
      const targetSrc = String(audio.src || '');
      let sameSrcReplays = 0;
      const origPlay = audio.play.bind(audio);
      audio.play = (...args: unknown[]) => {
        if (String(audio.src || '') === targetSrc) {
          sameSrcReplays += 1;
        }
        return origPlay(...args);
      };
      g.__getSameSrcReplayCount = () => sameSrcReplays;
      return targetSrc;
    });
    expect(finishedSrc).toContain('/api/audio/');

    // Drop WS, then fire 'ended' while WS is disconnected
    serverSockets.at(-1)?.close();
    await expect(reconnectPlayer.locator('#player-ws-pill')).toHaveText('Reconectando...', {
      timeout: 5_000,
    });
    await reconnectPlayer.evaluate(() => {
      const g = globalThis as any;
      const audio = g.document.getElementById('tts-audio');
      audio.dispatchEvent(new g.Event('ended'));
    });

    // Wait for automatic 2s WS reconnect and verify buffered playback_ended flushed without replaying
    await expect(reconnectPlayer.locator('#player-ws-pill')).toHaveText('Reproductor Conectado', {
      timeout: 8_000,
    });
    await expect
      .poll(() => sentFrames.some((f) => f.includes('"type":"playback_ended"')), { timeout: 5_000 })
      .toBe(true);
    const replayCount = await reconnectPlayer.evaluate(
      () => (globalThis as any).__getSameSrcReplayCount() as number,
    );
    expect(replayCount).toBe(0);

    expect(consoleErrors).toEqual([]);
    expect(failedResponses).toEqual([]);

    await reconnectPlayer.close();
    await httpDock.close();
    await context.close();
  });

  test('disables #btn-save-settings during slow PATCH /api/config, prevents overlapping submits, and preserves mid-save edits and 1-click mutes', async ({
    browser,
  }) => {
    const context = await browser.newContext();
    const consoleErrors: string[] = [];
    const failedResponses: string[] = [];

    const dockPage = await context.newPage();
    let expectingSimulated500 = false;
    dockPage.on('pageerror', (err) => consoleErrors.push(`dock pageerror: ${err.message}`));
    dockPage.on('console', (msg) => {
      if (msg.type() === 'error') {
        if (expectingSimulated500 && msg.text().includes('500')) {
          return;
        }
        consoleErrors.push(`dock console: ${msg.text()}`);
      }
    });
    dockPage.on('response', (res) => {
      if (res.status() >= 400 && !(expectingSimulated500 && res.status() === 500)) {
        failedResponses.push(`${res.status()} ${res.url()}`);
      }
    });

    await dockPage.goto('/dock');
    await expect(dockPage.locator('#pill-source')).toContainText('mock: connected');
    await dockPage.locator('#heading-settings').click();
    await expect(dockPage.locator('#blocked-words-input')).toBeVisible();

    // Ensure a real mock message exists so we can click 1-click mute during the slow save
    const firstMuteBtn = dockPage.locator('#feed-list .btn-mute-user:not([disabled])').first();
    await expect(firstMuteBtn).toBeVisible({ timeout: 8_000 });
    const midSaveMutedAuthor = (await firstMuteBtn.getAttribute('data-author-name')) ?? '';
    expect(midSaveMutedAuthor.length).toBeGreaterThan(0);

    let patchCount = 0;
    const patchPayloads: Array<Record<string, any>> = [];
    let releaseSlowPatch: (() => void) | null = null;
    let slowPatchStartedResolve: (() => void) | null = null;
    const slowPatchStarted = new Promise<void>((resolve) => {
      slowPatchStartedResolve = resolve;
    });
    let failNextPatch = false;

    await dockPage.route('**/api/config', async (route) => {
      if (route.request().method() !== 'PATCH') {
        await route.continue();
        return;
      }
      patchCount += 1;
      patchPayloads.push(route.request().postDataJSON() as Record<string, any>);
      if (failNextPatch) {
        failNextPatch = false;
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: 'Error simulado al guardar' }),
        });
        return;
      }
      if (patchCount === 1) {
        const holdPromise = new Promise<void>((resolve) => {
          releaseSlowPatch = resolve;
        });
        slowPatchStartedResolve?.();
        await holdPromise;
        // Forward PATCH #1 to the real server AFTER WS mute_user already landed (tests both slow response & HTTP/WS reordering)
        await route.continue();
        return;
      }
      await route.continue();
    });

    // 1) Edit a field before submit and start a slow save
    await dockPage.locator('#blocked-words-input').fill('antes_save');
    await dockPage.locator('#btn-save-settings').click();
    await slowPatchStarted;

    // Button must be disabled while PATCH is in flight, and programmatic requestSubmit must not overlap
    await expect(dockPage.locator('#btn-save-settings')).toBeDisabled();
    await dockPage.evaluate(() => {
      const form = (globalThis as any).document.getElementById('settings-form');
      form?.dispatchEvent(
        new (globalThis as any).Event('submit', { bubbles: true, cancelable: true }),
      );
    });
    expect(patchCount).toBe(1);
    expect(patchPayloads[0]?.filters?.blockedUsers).toBeUndefined();

    // 2) Perform mid-save edits + mid-save 1-click mute while PATCH #1 is still in flight
    await dockPage.locator('#blocked-words-input').fill('antes_save, editado_mid_save');
    await dockPage.locator('#chk-ignore-owner').check();
    await dockPage.locator('#obs-password-input').fill('clave-mid-save');
    await dockPage
      .locator(
        `#feed-list .btn-mute-user[data-author-name="${midSaveMutedAuthor.replace(/"/g, '\\"')}"]`,
      )
      .first()
      .click();
    await expect
      .poll(async () => {
        const st = await (await dockPage.request.get('/api/state')).json();
        return st.config.filters.blockedUsers.includes(midSaveMutedAuthor);
      })
      .toBe(true);

    // 3) Release PATCH #1 response and confirm button re-enables WITHOUT clobbering mid-save edits or 1-click mute
    releaseSlowPatch!();
    await expect(dockPage.locator('#btn-save-settings')).toBeEnabled({ timeout: 5_000 });
    await expect(dockPage.locator('#toast-message')).toContainText('Configuración guardada');

    await expect(dockPage.locator('#blocked-words-input')).toHaveValue(
      'antes_save, editado_mid_save',
    );
    await expect(dockPage.locator('#chk-ignore-owner')).toBeChecked();
    await expect(dockPage.locator('#obs-password-input')).toHaveValue('clave-mid-save');
    await expect(dockPage.locator('#blocked-users-input')).toHaveValue(
      new RegExp(midSaveMutedAuthor.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    );

    // 4) Next save persists ALL mid-save edits AND preserves the mid-save 1-click mute
    await dockPage.locator('#btn-save-settings').click();
    await expect(dockPage.locator('#btn-save-settings')).toBeEnabled({ timeout: 5_000 });
    await expect(dockPage.locator('#obs-password-input')).toHaveValue('');

    const persisted = await (await dockPage.request.get('/api/state')).json();
    expect(persisted.config.filters.blockedWords).toEqual(['antes_save', 'editado_mid_save']);
    expect(persisted.config.filters.ignoreOwner).toBe(true);
    expect(persisted.config.filters.blockedUsers).toContain(midSaveMutedAuthor);
    expect(persisted.hasObsPassword).toBe(true);

    // 5) Failed PATCH re-enables #btn-save-settings in finally and keeps unsaved dirty input intact
    failNextPatch = true;
    expectingSimulated500 = true;
    await dockPage.locator('#blocked-words-input').fill('sin_perder_tras_error');
    await dockPage.locator('#btn-save-settings').click();
    await expect(dockPage.locator('#toast-message')).toContainText('Error simulado al guardar');
    expectingSimulated500 = false;
    await expect(dockPage.locator('#btn-save-settings')).toBeEnabled();
    await expect(dockPage.locator('#blocked-words-input')).toHaveValue('sin_perder_tras_error');

    // Clean up test state (clear password and restore ignoreOwner=false)
    await dockPage.locator('#chk-ignore-owner').uncheck();
    await dockPage.locator('#chk-obs-clear-password').check();
    await dockPage.locator('#btn-save-settings').click();
    await expect(dockPage.locator('#chk-obs-clear-password')).toBeDisabled({ timeout: 5_000 });
    await expect(dockPage.locator('#btn-save-settings')).toBeEnabled();

    expect(consoleErrors).toEqual([]);
    expect(failedResponses).toEqual([]);

    await context.close();
  });
});
