const $ = (id) => document.getElementById(id);

const els = {
  pillSource: $('pill-source'),
  pillTts: $('pill-tts'),
  pillObs: $('pill-obs'),
  pillAudioRoute: $('pill-audio-route'),
  playerBanner: $('player-missing-banner'),
  playerDuplicateBanner: $('player-duplicate-banner'),
  playerDuplicateText: $('player-duplicate-text'),
  sourceForm: $('source-form'),
  targetInput: $('target-input'),
  sourceModeSelect: $('source-mode-select'),
  btnConnect: $('btn-connect'),
  sourceStatusDetail: $('source-status-detail'),
  btnPause: $('btn-pause'),
  btnSkip: $('btn-skip'),
  btnClear: $('btn-clear'),
  btnStreamAudio: $('btn-stream-audio'),
  dockNowPlaying: $('dock-now-playing'),
  dockNowAuthor: $('dock-now-author'),
  dockNowMeta: $('dock-now-meta'),
  dockNowText: $('dock-now-text'),
  btnMuteCurrent: $('btn-mute-current'),
  testSpeechForm: $('test-speech-form'),
  testTextInput: $('test-text-input'),
  statReceived: $('stat-received'),
  statSpoken: $('stat-spoken'),
  statFiltered: $('stat-filtered'),
  statQueued: $('stat-queued'),
  statCache: $('stat-cache'),
  statFallbacks: $('stat-fallbacks'),
  settingsForm: $('settings-form'),
  btnSaveSettings: $('btn-save-settings'),
  voiceSelect: $('voice-select'),
  engineModeSelect: $('engine-mode-select'),
  rateInput: $('rate-input'),
  pitchInput: $('pitch-input'),
  volumeInput: $('volume-input'),
  volumeValue: $('volume-value'),
  cooldownInput: $('cooldown-input'),
  maxlenInput: $('maxlen-input'),
  maxQueueInput: $('max-queue-input'),
  maxEmojisInput: $('max-emojis-input'),
  blockedUsersInput: $('blocked-users-input'),
  blockedWordsInput: $('blocked-words-input'),
  obsUrlInput: $('obs-url-input'),
  obsPasswordInput: $('obs-password-input'),
  chkObsClearPassword: $('chk-obs-clear-password'),
  obsPlayerNameInput: $('obs-player-name-input'),
  obsSignalNameInput: $('obs-signal-name-input'),
  chkTtsEnabled: $('chk-tts-enabled'),
  chkSpeakAuthor: $('chk-speak-author'),
  chkStripUrls: $('chk-strip-urls'),
  chkIgnoreCommands: $('chk-ignore-commands'),
  chkIgnoreOwner: $('chk-ignore-owner'),
  chkMembersOnly: $('chk-members-only'),
  chkObsEnabled: $('chk-obs-enabled'),
  queueCount: $('queue-count'),
  queueList: $('queue-list'),
  feedList: $('feed-list'),
  toast: $('toast'),
  toastMessage: $('toast-message'),
  toastClose: $('toast-close'),
};

const SOURCE_FORM_FIELD_IDS = ['target-input', 'source-mode-select'];
const SETTINGS_FORM_FIELD_IDS = [
  'voice-select',
  'engine-mode-select',
  'rate-input',
  'pitch-input',
  'volume-input',
  'cooldown-input',
  'maxlen-input',
  'max-queue-input',
  'max-emojis-input',
  'blocked-users-input',
  'blocked-words-input',
  'obs-url-input',
  'obs-password-input',
  'chk-obs-clear-password',
  'obs-player-name-input',
  'obs-signal-name-input',
  'chk-tts-enabled',
  'chk-speak-author',
  'chk-strip-urls',
  'chk-ignore-commands',
  'chk-ignore-owner',
  'chk-members-only',
  'chk-obs-enabled',
];

const dirtyFields = new Set();
const fieldEditGen = new Map();

let ws = null;
let reconnectTimer = null;
let toastTimer = null;
let currentVoice = 'es-CO-GonzaloNeural';
let currentBlockedUsers = [];
let currentTtsEnabled = true;
let currentIsPaused = false;
let currentPlayerCount = 0;
let currentServerTarget = '';
let currentServerSourceMode = 'auto';
let currentSpeech = null;
let hasConnectedWsOnce = false;
let sourceSubmitting = false;
let settingsSubmitting = false;

const FEED_STATUS_LABELS = {
  queued: 'En cola',
  spoken: 'Leído',
  filtered: 'Filtrado',
  dropped: 'Omitido',
  error: 'Error',
  deduplicated: 'Duplicado',
};

const FEED_REASON_LABELS = {
  blocked_user: 'usuario bloqueado',
  blocked_word: 'palabra bloqueada',
  bot_command: 'comando !',
  cooldown: 'cooldown',
  owner_ignored: 'propietario',
  members_only: 'solo miembros',
  moderator_deleted: 'moderado',
  empty_after_sanitize: 'vacío',
  tts_disabled: 'TTS desactivado',
  skipped: 'saltado',
  queue_cleared: 'cola vaciada',
  queue_overflow: 'cola saturada',
  queue_full: 'cola llena',
  playback_error: 'error de reproducción',
};

function formatFeedStatus(entry) {
  const base = FEED_STATUS_LABELS[entry.status] ?? entry.status;
  if (!entry.reason) {
    return base;
  }
  const reasonLabel = FEED_REASON_LABELS[entry.reason] ?? entry.reason;
  return `${base} (${reasonLabel})`;
}

function getFieldEditGen(id) {
  return fieldEditGen.get(id) ?? 0;
}

function markFieldDirty(id) {
  dirtyFields.add(id);
  fieldEditGen.set(id, getFieldEditGen(id) + 1);
}

function snapshotFieldGens(ids) {
  const snap = new Map();
  for (const id of ids) {
    snap.set(id, getFieldEditGen(id));
  }
  return snap;
}

function clearUnchangedDirtyFields(ids, submittedGens) {
  for (const id of ids) {
    if (getFieldEditGen(id) === (submittedGens.get(id) ?? 0)) {
      dirtyFields.delete(id);
    }
  }
}

function trackDirtyFields(ids) {
  for (const id of ids) {
    const el = $(id);
    if (!el) continue;
    const mark = () => markFieldDirty(id);
    el.addEventListener('input', mark);
    el.addEventListener('change', mark);
  }
}

trackDirtyFields([...SOURCE_FORM_FIELD_IDS, ...SETTINGS_FORM_FIELD_IDS]);

const syncVolumeLabel = () => {
  if (els.volumeValue && els.volumeInput) {
    els.volumeValue.textContent = `${els.volumeInput.value}%`;
  }
};
els.volumeInput?.addEventListener('input', syncVolumeLabel);
els.volumeInput?.addEventListener('change', syncVolumeLabel);

els.obsPasswordInput?.addEventListener('input', () => {
  if (els.obsPasswordInput && els.obsPasswordInput.value.length > 0 && els.chkObsClearPassword) {
    els.chkObsClearPassword.checked = false;
  }
});

els.chkObsClearPassword?.addEventListener('change', () => {
  if (els.chkObsClearPassword?.checked && els.obsPasswordInput) {
    els.obsPasswordInput.value = '';
  }
});

function hideToast() {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (!els.toast) {
    return;
  }
  els.toast.classList.remove('toast-open');
  try {
    if (els.toast.matches(':popover-open')) {
      els.toast.hidePopover();
    }
  } catch {
    // Ignore hide failure
  }
}

function showToast(level, message) {
  if (!els.toast || !els.toastMessage) {
    return;
  }
  els.toast.dataset.level = level;
  els.toastMessage.textContent = message;
  try {
    if (!els.toast.matches(':popover-open')) {
      els.toast.showPopover();
    }
  } catch {
    els.toast.classList.add('toast-open');
  }
  if (toastTimer) {
    clearTimeout(toastTimer);
  }
  toastTimer = setTimeout(hideToast, 5_000);
}

els.toastClose?.addEventListener('click', hideToast);

function setPill(el, text, tone) {
  if (!el) return;
  el.textContent = text;
  el.dataset.tone = tone;
}

function sendWs(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
    return true;
  }
  return false;
}

async function sendControl(type, payload = {}) {
  if (sendWs({ type, ...payload })) {
    return true;
  }
  try {
    const res = await fetch(`/api/control/${encodeURIComponent(type)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Error al enviar control' }));
      showToast('error', err.error ?? 'Error al enviar control');
      return false;
    }
    return true;
  } catch {
    showToast('error', 'No se pudo conectar con el servidor');
    return false;
  }
}

function renderPlayerBanner(playerCount) {
  const count = Math.max(0, Number(playerCount) || 0);
  currentPlayerCount = count;
  if (els.playerBanner) {
    els.playerBanner.classList.toggle('hidden', count > 0);
  }
  if (els.playerDuplicateBanner) {
    els.playerDuplicateBanner.classList.toggle('hidden', count <= 1);
  }
  if (els.playerDuplicateText && count > 1) {
    els.playerDuplicateText.textContent = `Hay ${count} reproductores /player conectados simultáneamente (puede producir eco). Cierra las pestañas duplicadas y deja solo uno activo.`;
  }
}

function renderDockNowPlaying(speech) {
  currentSpeech = speech ?? null;
  if (!els.dockNowPlaying || !els.dockNowAuthor || !els.dockNowMeta || !els.dockNowText) {
    return;
  }
  if (!currentSpeech) {
    els.dockNowPlaying.dataset.active = 'false';
    els.dockNowPlaying.dataset.priority = 'normal';
    els.dockNowAuthor.textContent = 'Leyendo ahora: En espera';
    els.dockNowMeta.textContent = 'Sin reproducción activa';
    els.dockNowText.textContent = 'Esperando mensajes del chat...';
    if (els.btnMuteCurrent) {
      els.btnMuteCurrent.classList.add('hidden');
      delete els.btnMuteCurrent.dataset.authorName;
      delete els.btnMuteCurrent.dataset.authorId;
    }
    return;
  }

  const ev = currentSpeech.item.event;
  els.dockNowPlaying.dataset.active = 'true';
  els.dockNowPlaying.dataset.priority = ev.priority ?? 'normal';
  els.dockNowAuthor.textContent = ev.amountDisplay
    ? `Leyendo ahora: ${ev.authorName} (${ev.amountDisplay})`
    : `Leyendo ahora: ${ev.authorName}`;
  els.dockNowMeta.textContent = `Motor: ${String(currentSpeech.provider || 'tts').toUpperCase()}`;
  els.dockNowText.textContent = currentSpeech.item.spokenText;

  if (els.btnMuteCurrent) {
    const canMute = Boolean(ev.authorName && ev.authorId !== 'local_tester');
    els.btnMuteCurrent.classList.toggle('hidden', !canMute);
    if (canMute) {
      els.btnMuteCurrent.dataset.authorName = ev.authorName;
      els.btnMuteCurrent.dataset.authorId = ev.authorId || '';
      setMuteButtonState(els.btnMuteCurrent, isUserBlocked(ev.authorName, ev.authorId));
    }
  }
}

function renderSourceStatus(status) {
  const mapTone = {
    connected: 'ok',
    connecting: 'warn',
    reconnecting: 'warn',
    fallback: 'warn',
    error: 'danger',
    disconnected: 'neutral',
  };
  const label = status.activeProvider ? `${status.activeProvider}: ${status.state}` : status.state;
  setPill(els.pillSource, `Chat: ${label}`, mapTone[status.state] ?? 'neutral');
  if (els.sourceStatusDetail) {
    const extra = status.quotaUnitsUsed > 0 ? ` | Cuota API: ${status.quotaUnitsUsed} u` : '';
    els.sourceStatusDetail.textContent = `${status.message}${extra}`;
  }
}

function renderObsStatus(connected, streamAudio) {
  setPill(
    els.pillObs,
    connected ? 'OBS: Conectado' : 'OBS: Sin conexión',
    connected ? 'ok' : 'neutral',
  );
  setPill(
    els.pillAudioRoute,
    streamAudio ? 'Salida: Directo + Audífonos' : 'Salida: Solo Audífonos',
    streamAudio ? 'warn' : 'ok',
  );
  if (els.btnStreamAudio) {
    els.btnStreamAudio.textContent = streamAudio
      ? 'Enviar al directo: SÍ'
      : 'Enviar al directo: NO';
    els.btnStreamAudio.setAttribute('aria-pressed', String(streamAudio));
    els.btnStreamAudio.classList.toggle('btn-warn', streamAudio);
  }
}

function renderTtsPill() {
  if (!currentTtsEnabled) {
    setPill(els.pillTts, 'TTS: Desactivado', 'neutral');
    return;
  }
  setPill(
    els.pillTts,
    currentIsPaused ? 'TTS: Pausado' : 'TTS: Activo',
    currentIsPaused ? 'warn' : 'ok',
  );
}

function renderQueue(queue, isPaused) {
  currentIsPaused = Boolean(isPaused);
  if (els.queueCount) {
    els.queueCount.textContent = String(queue.length);
  }
  if (els.statQueued) {
    els.statQueued.textContent = String(queue.length);
  }
  if (els.btnPause) {
    els.btnPause.textContent = currentIsPaused ? 'Reanudar TTS' : 'Pausar TTS';
    els.btnPause.setAttribute('aria-pressed', String(currentIsPaused));
  }
  renderTtsPill();

  if (!els.queueList) return;
  els.queueList.replaceChildren();
  for (const item of queue) {
    els.queueList.appendChild(createMessageNode(item.event, item.spokenText, item.priority));
  }
}

function normalizeHandle(raw) {
  return String(raw || '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase();
}

function listContainsBlockedEntry(list, authorName, authorId) {
  const normName = normalizeHandle(authorName);
  const normId = (authorId || '').trim().toLowerCase();
  return list.some((entry) => {
    const rawEntry = String(entry).trim().toLowerCase();
    const normEntry = normalizeHandle(entry);
    return (
      (normEntry && normName && normEntry === normName) ||
      (normId && rawEntry && (rawEntry === normId || normEntry === normId))
    );
  });
}

function isUserBlocked(authorName, authorId) {
  return listContainsBlockedEntry(currentBlockedUsers, authorName, authorId);
}

function setMuteButtonState(btn, blocked) {
  const authorName = btn.dataset.authorName || '';
  btn.disabled = blocked;
  btn.textContent = blocked ? 'Silenciado' : 'Silenciar';
  btn.setAttribute(
    'aria-label',
    blocked ? `Silenciado: ${authorName}` : `Silenciar usuario ${authorName}`,
  );
}

function syncMuteButtons() {
  if (els.feedList) {
    const buttons = els.feedList.querySelectorAll('.btn-mute-user');
    for (const btn of buttons) {
      const blocked = isUserBlocked(btn.dataset.authorName, btn.dataset.authorId);
      setMuteButtonState(btn, blocked);
    }
  }
  if (els.btnMuteCurrent && !els.btnMuteCurrent.classList.contains('hidden')) {
    const blocked = isUserBlocked(
      els.btnMuteCurrent.dataset.authorName,
      els.btnMuteCurrent.dataset.authorId,
    );
    setMuteButtonState(els.btnMuteCurrent, blocked);
  }
}

function addOptimisticBlockedUser(authorName, authorId) {
  const next = [...currentBlockedUsers];
  const added = [];
  if (authorName && !listContainsBlockedEntry(next, authorName, '')) {
    next.push(authorName);
    added.push(authorName);
  }
  if (authorId && !listContainsBlockedEntry(next, '', authorId)) {
    next.push(authorId);
    added.push(authorId);
  }
  currentBlockedUsers = next;
  if (els.blockedUsersInput) {
    if (!dirtyFields.has('blocked-users-input')) {
      els.blockedUsersInput.value = currentBlockedUsers.join(', ');
    } else if (added.length > 0) {
      const existingTyped = els.blockedUsersInput.value
        .split(',')
        .map((u) => u.trim())
        .filter(Boolean);
      for (const entry of added) {
        if (!listContainsBlockedEntry(existingTyped, entry, entry)) {
          existingTyped.push(entry);
        }
      }
      els.blockedUsersInput.value = existingTyped.join(', ');
    }
  }
  syncMuteButtons();
}

function rollbackMuteButton(btn, authorName, authorId) {
  if (
    btn.dataset.authorName === authorName &&
    (btn.dataset.authorId || '') === (authorId || '') &&
    !btn.classList.contains('hidden')
  ) {
    setMuteButtonState(btn, isUserBlocked(authorName, authorId));
  }
}

async function muteUser(authorName, authorId, btn) {
  setMuteButtonState(btn, true);

  if (sendWs({ type: 'mute_user', authorName, authorId })) {
    addOptimisticBlockedUser(authorName, authorId);
    showToast('info', `Usuario "${authorName}" silenciado`);
    return;
  }

  try {
    const res = await fetch('/api/control/mute_user', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ authorName, authorId }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Error al silenciar usuario' }));
      showToast('error', err.error ?? 'Error al silenciar usuario');
      rollbackMuteButton(btn, authorName, authorId);
      return;
    }
    addOptimisticBlockedUser(authorName, authorId);
    showToast('info', `Usuario "${authorName}" silenciado`);
  } catch {
    showToast('error', 'No se pudo conectar para silenciar usuario');
    rollbackMuteButton(btn, authorName, authorId);
  }
}

function createMessageNode(event, bodyText, tagText, options = {}) {
  const wrap = document.createElement('article');
  wrap.className = 'msg-item';
  wrap.dataset.priority = event.priority;
  if (event.id) {
    wrap.dataset.eventId = event.id;
  }

  const head = document.createElement('div');
  head.className = 'msg-head';

  const author = document.createElement('span');
  author.className = 'msg-author';
  author.textContent = event.amountDisplay
    ? `${event.authorName} (${event.amountDisplay})`
    : event.authorName;

  const actions = document.createElement('div');
  actions.className = 'msg-head-actions';

  const meta = document.createElement('span');
  meta.className = 'msg-meta';
  meta.textContent = tagText;
  actions.appendChild(meta);

  if (options.showMuteButton) {
    const muteBtn = document.createElement('button');
    muteBtn.type = 'button';
    muteBtn.className = 'btn-mute-user';
    muteBtn.dataset.authorName = event.authorName;
    muteBtn.dataset.authorId = event.authorId || '';
    const blocked = isUserBlocked(event.authorName, event.authorId);
    setMuteButtonState(muteBtn, blocked);
    muteBtn.addEventListener('click', () => {
      void muteUser(event.authorName, event.authorId, muteBtn);
    });
    actions.appendChild(muteBtn);
  }

  const body = document.createElement('p');
  body.className = 'msg-body';
  body.textContent = bodyText;

  head.append(author, actions);
  wrap.append(head, body);
  return wrap;
}

function createFeedNode(entry) {
  const canMute = Boolean(entry.event?.authorName && entry.event?.authorId !== 'local_tester');
  const node = createMessageNode(entry.event, entry.event.text, formatFeedStatus(entry), {
    showMuteButton: canMute,
  });
  node.dataset.status = entry.status;
  if (entry.reason) {
    node.dataset.reason = entry.reason;
  }
  return node;
}

function renderFeed(items) {
  if (!els.feedList) return;
  els.feedList.replaceChildren();
  const seen = new Set();
  const reversed = [...items].reverse();
  let rendered = 0;
  for (const entry of reversed) {
    if (entry.event?.id) {
      if (seen.has(entry.event.id)) {
        continue;
      }
      seen.add(entry.event.id);
    }
    els.feedList.appendChild(createFeedNode(entry));
    rendered += 1;
    if (rendered >= 100) {
      break;
    }
  }
}

function prependFeed(entry) {
  if (!els.feedList) return;
  const statusLabel = formatFeedStatus(entry);
  const existing = entry.event?.id
    ? Array.from(els.feedList.children).find((node) => node.dataset.eventId === entry.event.id)
    : null;
  if (existing) {
    existing.dataset.status = entry.status;
    if (entry.reason) {
      existing.dataset.reason = entry.reason;
    } else {
      delete existing.dataset.reason;
    }
    const meta = existing.querySelector('.msg-meta');
    if (meta) {
      meta.textContent = statusLabel;
    }
    const muteBtn = existing.querySelector('.btn-mute-user');
    if (muteBtn) {
      const blocked = isUserBlocked(entry.event.authorName, entry.event.authorId);
      setMuteButtonState(muteBtn, blocked);
    }
    return;
  }

  els.feedList.prepend(createFeedNode(entry));
  while (els.feedList.children.length > 100) {
    els.feedList.lastElementChild?.remove();
  }
}

function renderStats(stats) {
  if (els.statReceived) els.statReceived.textContent = String(stats.received);
  if (els.statSpoken) els.statSpoken.textContent = String(stats.spoken);
  if (els.statFiltered) els.statFiltered.textContent = String(stats.filtered);
  if (els.statCache) els.statCache.textContent = String(stats.cacheHits);
  if (els.statFallbacks) els.statFallbacks.textContent = String(stats.ttsFallbacks);
}

function setFieldIfClean(el, prop, value) {
  if (el && !dirtyFields.has(el.id)) {
    el[prop] = value;
  }
}

function applyConfigToForm(config, hasObsPassword = false) {
  currentServerTarget = config.target ?? '';
  currentServerSourceMode = config.sourceMode ?? 'auto';
  setFieldIfClean(els.targetInput, 'value', currentServerTarget);
  setFieldIfClean(els.sourceModeSelect, 'value', currentServerSourceMode);

  currentVoice = config.tts.voice;
  if (els.voiceSelect && !dirtyFields.has('voice-select')) {
    const hasVoiceOption = Array.from(els.voiceSelect.options).some(
      (opt) => opt.value === currentVoice,
    );
    if (!hasVoiceOption && currentVoice) {
      const tempOpt = document.createElement('option');
      tempOpt.value = currentVoice;
      tempOpt.textContent = currentVoice;
      els.voiceSelect.prepend(tempOpt);
    }
    els.voiceSelect.value = currentVoice;
  }
  setFieldIfClean(els.engineModeSelect, 'value', config.tts.engineMode);
  setFieldIfClean(els.rateInput, 'value', config.tts.rate);
  setFieldIfClean(els.pitchInput, 'value', config.tts.pitch);

  if (els.volumeInput && !dirtyFields.has('volume-input')) {
    const pct = Math.round(Number(config.tts.volume ?? 1) * 100);
    els.volumeInput.value = String(pct);
    if (els.volumeValue) {
      els.volumeValue.textContent = `${pct}%`;
    }
  }

  setFieldIfClean(els.cooldownInput, 'value', String(config.filters.cooldownMs));
  setFieldIfClean(els.maxlenInput, 'value', String(config.filters.maxLength));
  setFieldIfClean(els.maxQueueInput, 'value', String(config.tts.maxQueueSize ?? 40));
  setFieldIfClean(els.maxEmojisInput, 'value', String(config.filters.maxEmojiCount ?? 6));

  currentBlockedUsers = Array.isArray(config.filters.blockedUsers)
    ? [...config.filters.blockedUsers]
    : [];
  setFieldIfClean(els.blockedUsersInput, 'value', currentBlockedUsers.join(', '));
  setFieldIfClean(els.blockedWordsInput, 'value', (config.filters.blockedWords ?? []).join(', '));

  setFieldIfClean(els.obsUrlInput, 'value', config.obs.url);
  if (els.obsPasswordInput) {
    els.obsPasswordInput.placeholder = hasObsPassword ? '•••••••• (guardada)' : 'Opcional';
    if (!dirtyFields.has('obs-password-input')) {
      els.obsPasswordInput.value = '';
    }
  }
  if (els.chkObsClearPassword) {
    els.chkObsClearPassword.disabled = !hasObsPassword;
    if (!hasObsPassword || !dirtyFields.has('chk-obs-clear-password')) {
      els.chkObsClearPassword.checked = false;
    }
  }
  setFieldIfClean(els.obsPlayerNameInput, 'value', config.obs.playerInputName);
  setFieldIfClean(
    els.obsSignalNameInput,
    'value',
    config.obs.signalInputName ?? 'YT Chat TTS Signal',
  );

  currentTtsEnabled = Boolean(config.tts.enabled);
  setFieldIfClean(els.chkTtsEnabled, 'checked', currentTtsEnabled);
  setFieldIfClean(els.chkSpeakAuthor, 'checked', Boolean(config.tts.speakAuthor));
  setFieldIfClean(els.chkStripUrls, 'checked', Boolean(config.filters.stripUrls));
  setFieldIfClean(els.chkIgnoreCommands, 'checked', Boolean(config.filters.ignoreBotCommands));
  setFieldIfClean(els.chkIgnoreOwner, 'checked', Boolean(config.filters.ignoreOwner));
  setFieldIfClean(els.chkMembersOnly, 'checked', Boolean(config.filters.readMembersOnly));
  setFieldIfClean(els.chkObsEnabled, 'checked', Boolean(config.obs.enabled));

  renderTtsPill();
  syncMuteButtons();
}

function handleSnapshot(snap) {
  const hasPwd = Boolean(snap.hasObsPassword ?? snap.config?.hasObsPassword);
  applyConfigToForm(snap.config, hasPwd);
  renderPlayerBanner(snap.playerCount ?? 0);
  renderSourceStatus(snap.sourceStatus);
  renderObsStatus(snap.obsConnected, snap.obsStreamAudio);
  renderDockNowPlaying(snap.currentSpeech ?? null);
  renderQueue(snap.queue, snap.isPaused);
  renderFeed(snap.recentMessages);
  renderStats(snap.stats);
}

async function patchConfig(patch) {
  try {
    const res = await fetch('/api/config', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Error al guardar' }));
      const detail = err.issues?.[0]?.message;
      const msg = detail
        ? `${err.error ?? 'Error al guardar configuración'}: ${detail}`
        : (err.error ?? 'Error al guardar configuración');
      showToast('error', msg);
      return null;
    }
    const updated = await res.json();
    showToast('info', 'Configuración guardada');
    return updated;
  } catch {
    showToast('error', 'Error de red al guardar configuración');
    return null;
  }
}

async function loadVoices() {
  if (!els.voiceSelect) return;
  try {
    const res = await fetch('/api/voices');
    if (!res.ok) return;
    const data = await res.json();
    const isVoiceDirty = dirtyFields.has('voice-select');
    const selectedBefore = isVoiceDirty ? els.voiceSelect.value : '';
    const targetVoice = selectedBefore || currentVoice;
    els.voiceSelect.replaceChildren();
    let foundTarget = false;
    for (const v of data.voices ?? []) {
      const opt = document.createElement('option');
      opt.value = v.ShortName;
      opt.textContent = `${v.Locale} — ${v.FriendlyName}`;
      if (v.ShortName === targetVoice) {
        foundTarget = true;
      }
      els.voiceSelect.appendChild(opt);
    }
    if (!foundTarget && targetVoice) {
      const fallback = document.createElement('option');
      fallback.value = targetVoice;
      fallback.textContent = targetVoice;
      els.voiceSelect.prepend(fallback);
    }
    if (targetVoice) {
      els.voiceSelect.value = targetVoice;
    }
  } catch {
    // Keep existing options if request fails
  }
}

function isImeComposing(event) {
  return event.isComposing || event.keyCode === 229;
}

els.targetInput?.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && isImeComposing(event)) {
    event.preventDefault();
  }
});

els.testTextInput?.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && isImeComposing(event)) {
    event.preventDefault();
  }
});

els.sourceForm?.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (sourceSubmitting) {
    return;
  }
  const target = els.targetInput?.value.trim() ?? '';
  const sourceMode = els.sourceModeSelect?.value ?? 'auto';
  if (els.targetInput) {
    els.targetInput.value = target;
  }

  if (!target && sourceMode !== 'mock' && !currentServerTarget) {
    showToast('warn', 'Ingresa una URL, Video ID o @canal de YouTube para conectar');
    return;
  }

  sourceSubmitting = true;
  if (els.btnConnect) {
    els.btnConnect.disabled = true;
  }
  const submittedGens = snapshotFieldGens(SOURCE_FORM_FIELD_IDS);
  try {
    if (target === currentServerTarget && sourceMode === currentServerSourceMode) {
      const ok = await sendControl('reconnect_source');
      if (ok) {
        clearUnchangedDirtyFields(SOURCE_FORM_FIELD_IDS, submittedGens);
        showToast('info', 'Reconectando al chat en vivo...');
      }
      return;
    }

    const updated = await patchConfig({ target, sourceMode });
    if (updated) {
      clearUnchangedDirtyFields(SOURCE_FORM_FIELD_IDS, submittedGens);
      applyConfigToForm(updated, Boolean(updated.hasObsPassword));
    }
  } finally {
    sourceSubmitting = false;
    if (els.btnConnect) {
      els.btnConnect.disabled = false;
    }
  }
});

els.testSpeechForm?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = els.testTextInput?.value.trim() ?? '';
  try {
    const res = await fetch('/api/control/test_speech', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({ error: 'Error al probar voz' }));
      showToast('error', err.error ?? 'Error al probar voz');
      return;
    }
    if (!currentTtsEnabled) {
      showToast(
        'warn',
        'TTS está desactivado: activa "Lectura TTS habilitada" para reproducir la prueba',
      );
    } else if (currentIsPaused) {
      showToast('info', 'TTS está pausado: la prueba quedó en cola');
    } else if (currentPlayerCount === 0) {
      showToast('warn', 'Prueba enviada: abre /player para escuchar el audio');
    }
  } catch {
    showToast('error', 'Error de red al enviar prueba de voz');
  }
});

els.settingsForm?.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (settingsSubmitting) {
    return;
  }
  const splitCommaList = (raw) =>
    (raw ?? '')
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean);

  const includeBlockedUsers = dirtyFields.has('blocked-users-input');
  const blockedUsers = includeBlockedUsers ? splitCommaList(els.blockedUsersInput?.value) : null;
  const blockedWords = splitCommaList(els.blockedWordsInput?.value);

  const obsPatch = {
    enabled: Boolean(els.chkObsEnabled?.checked),
    url: els.obsUrlInput?.value.trim() || 'ws://127.0.0.1:4455',
    playerInputName: els.obsPlayerNameInput?.value.trim() || 'YT Chat TTS Player',
    signalInputName: els.obsSignalNameInput?.value.trim() || 'YT Chat TTS Signal',
  };

  const typedPassword = els.obsPasswordInput?.value ?? '';
  if (els.chkObsClearPassword?.checked) {
    obsPatch.clearPassword = true;
  } else if (typedPassword.length > 0) {
    obsPatch.password = typedPassword;
  }

  const parseNumberInput = (el, fallback) => {
    const raw = el?.value;
    if (raw === undefined || raw === null || String(raw).trim() === '') {
      return fallback;
    }
    return Number(raw);
  };

  const volumeRatio = Math.min(1, Math.max(0, parseNumberInput(els.volumeInput, 100) / 100));

  settingsSubmitting = true;
  if (els.btnSaveSettings) {
    els.btnSaveSettings.disabled = true;
  }
  const submittedGens = snapshotFieldGens(SETTINGS_FORM_FIELD_IDS);

  try {
    const updated = await patchConfig({
      tts: {
        enabled: Boolean(els.chkTtsEnabled?.checked),
        engineMode: els.engineModeSelect?.value ?? 'auto',
        voice: els.voiceSelect?.value || currentVoice,
        rate: els.rateInput?.value.trim() || '+0%',
        pitch: els.pitchInput?.value.trim() || '+0Hz',
        volume: volumeRatio,
        speakAuthor: Boolean(els.chkSpeakAuthor?.checked),
        maxQueueSize: parseNumberInput(els.maxQueueInput, 40),
      },
      filters: {
        cooldownMs: parseNumberInput(els.cooldownInput, 4000),
        maxLength: parseNumberInput(els.maxlenInput, 180),
        maxEmojiCount: parseNumberInput(els.maxEmojisInput, 6),
        ...(blockedUsers !== null ? { blockedUsers } : {}),
        blockedWords,
        stripUrls: Boolean(els.chkStripUrls?.checked),
        ignoreBotCommands: Boolean(els.chkIgnoreCommands?.checked),
        ignoreOwner: Boolean(els.chkIgnoreOwner?.checked),
        readMembersOnly: Boolean(els.chkMembersOnly?.checked),
      },
      obs: obsPatch,
    });

    if (updated) {
      clearUnchangedDirtyFields(SETTINGS_FORM_FIELD_IDS, submittedGens);
      if (els.obsPasswordInput && !dirtyFields.has('obs-password-input')) {
        els.obsPasswordInput.value = '';
      }
      if (els.chkObsClearPassword && !dirtyFields.has('chk-obs-clear-password')) {
        els.chkObsClearPassword.checked = false;
      }
      applyConfigToForm(updated, Boolean(updated.hasObsPassword));
    }
  } finally {
    settingsSubmitting = false;
    if (els.btnSaveSettings) {
      els.btnSaveSettings.disabled = false;
    }
  }
});

els.btnPause?.addEventListener('click', () => void sendControl('toggle_pause'));
els.btnSkip?.addEventListener('click', () => void sendControl('skip'));
els.btnClear?.addEventListener('click', () => void sendControl('clear_queue'));
els.btnStreamAudio?.addEventListener('click', () => void sendControl('toggle_stream_audio'));
els.btnMuteCurrent?.addEventListener('click', () => {
  const authorName = els.btnMuteCurrent?.dataset.authorName || '';
  const authorId = els.btnMuteCurrent?.dataset.authorId || '';
  if (authorName) {
    void muteUser(authorName, authorId, els.btnMuteCurrent);
  }
});

function connectWs() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws?role=dock`);

  ws.addEventListener('open', () => {
    if (hasConnectedWsOnce) {
      void loadVoices();
    }
    hasConnectedWsOnce = true;
  });

  ws.addEventListener('message', (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }

    switch (msg.type) {
      case 'snapshot':
        handleSnapshot(msg.payload);
        break;
      case 'player_status':
        renderPlayerBanner(msg.payload?.playerCount ?? 0);
        break;
      case 'source_status':
        renderSourceStatus(msg.payload);
        break;
      case 'obs_status':
        renderObsStatus(msg.payload.connected, msg.payload.streamAudio);
        break;
      case 'play_audio':
        renderDockNowPlaying(msg.payload);
        break;
      case 'stop_audio':
        if (
          !msg.payload?.itemId ||
          (currentSpeech && currentSpeech.item?.id === msg.payload.itemId)
        ) {
          renderDockNowPlaying(null);
        }
        break;
      case 'queue_update':
        renderQueue(msg.payload.queue, msg.payload.isPaused);
        break;
      case 'chat_message':
        prependFeed(msg.payload);
        if (
          currentSpeech &&
          msg.payload?.event?.id === currentSpeech.item?.event?.id &&
          msg.payload.status !== 'queued'
        ) {
          renderDockNowPlaying(null);
        }
        break;
      case 'stats_update':
        renderStats(msg.payload);
        break;
      case 'toast':
        showToast(msg.payload.level, msg.payload.message);
        break;
      default:
        break;
    }
  });

  ws.addEventListener('error', () => {
    setPill(els.pillSource, 'Socket: Error de conexión', 'warn');
  });

  ws.addEventListener('close', () => {
    setPill(els.pillSource, 'Socket: Reconectando...', 'warn');
    renderDockNowPlaying(null);
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectWs, 2_000);
  });
}

connectWs();
void loadVoices();
