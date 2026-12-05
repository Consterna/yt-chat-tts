const $ = (id) => document.getElementById(id);

const els = {
  pillSource: $('pill-source'),
  pillTts: $('pill-tts'),
  pillObs: $('pill-obs'),
  pillAudioRoute: $('pill-audio-route'),
  playerBanner: $('player-missing-banner'),
  sourceForm: $('source-form'),
  targetInput: $('target-input'),
  sourceModeSelect: $('source-mode-select'),
  sourceStatusDetail: $('source-status-detail'),
  btnPause: $('btn-pause'),
  btnSkip: $('btn-skip'),
  btnClear: $('btn-clear'),
  btnStreamAudio: $('btn-stream-audio'),
  testSpeechForm: $('test-speech-form'),
  testTextInput: $('test-text-input'),
  statReceived: $('stat-received'),
  statSpoken: $('stat-spoken'),
  statFiltered: $('stat-filtered'),
  statQueued: $('stat-queued'),
  statCache: $('stat-cache'),
  statFallbacks: $('stat-fallbacks'),
  settingsForm: $('settings-form'),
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
  'chk-tts-enabled',
  'chk-speak-author',
  'chk-strip-urls',
  'chk-ignore-commands',
  'chk-ignore-owner',
  'chk-members-only',
  'chk-obs-enabled',
];

const dirtyFields = new Set();

let ws = null;
let reconnectTimer = null;
let toastTimer = null;
let currentVoice = 'es-CO-GonzaloNeural';
let currentBlockedUsers = [];
let currentTtsEnabled = true;
let currentIsPaused = false;

function trackDirtyFields(ids) {
  for (const id of ids) {
    const el = $(id);
    if (!el) continue;
    const mark = () => dirtyFields.add(id);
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
    return res.ok;
  } catch {
    return false;
  }
}

function renderPlayerBanner(playerCount) {
  if (els.playerBanner) {
    els.playerBanner.classList.toggle('hidden', Number(playerCount) > 0);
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

function isUserBlocked(authorName, authorId) {
  const normName = normalizeHandle(authorName);
  const normId = (authorId || '').trim().toLowerCase();
  return currentBlockedUsers.some((entry) => {
    const rawEntry = String(entry).trim().toLowerCase();
    const normEntry = normalizeHandle(entry);
    return (
      (normEntry && normName && normEntry === normName) ||
      (normId && rawEntry && (rawEntry === normId || normEntry === normId))
    );
  });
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
  if (!els.feedList) return;
  const buttons = els.feedList.querySelectorAll('.btn-mute-user');
  for (const btn of buttons) {
    const blocked = isUserBlocked(btn.dataset.authorName, btn.dataset.authorId);
    setMuteButtonState(btn, blocked);
  }
}

function addOptimisticBlockedUser(authorName, authorId) {
  const next = [...currentBlockedUsers];
  if (authorName && !isUserBlocked(authorName, '')) {
    next.push(authorName);
  }
  if (authorId && !isUserBlocked('', authorId)) {
    next.push(authorId);
  }
  currentBlockedUsers = next;
  syncMuteButtons();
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
      setMuteButtonState(btn, false);
      return;
    }
    addOptimisticBlockedUser(authorName, authorId);
    showToast('info', `Usuario "${authorName}" silenciado`);
  } catch {
    showToast('error', 'No se pudo conectar para silenciar usuario');
    setMuteButtonState(btn, false);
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
  const statusLabel = entry.reason ? `${entry.status} (${entry.reason})` : entry.status;
  return createMessageNode(entry.event, entry.event.text, statusLabel, { showMuteButton: true });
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
  const statusLabel = entry.reason ? `${entry.status} (${entry.reason})` : entry.status;
  const existing = entry.event?.id
    ? Array.from(els.feedList.children).find((node) => node.dataset.eventId === entry.event.id)
    : null;
  if (existing) {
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
  setFieldIfClean(els.targetInput, 'value', config.target ?? '');
  setFieldIfClean(els.sourceModeSelect, 'value', config.sourceMode ?? 'auto');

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
  const updated = await patchConfig({
    target: els.targetInput?.value.trim() ?? '',
    sourceMode: els.sourceModeSelect?.value ?? 'auto',
  });
  if (updated) {
    for (const id of SOURCE_FORM_FIELD_IDS) {
      dirtyFields.delete(id);
    }
    applyConfigToForm(updated, Boolean(updated.hasObsPassword));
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
    }
  } catch {
    showToast('error', 'Error de red al enviar prueba de voz');
  }
});

els.settingsForm?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const splitCommaList = (raw) =>
    (raw ?? '')
      .split(',')
      .map((u) => u.trim())
      .filter(Boolean);

  const blockedUsers = splitCommaList(els.blockedUsersInput?.value);
  const blockedWords = splitCommaList(els.blockedWordsInput?.value);

  const obsPatch = {
    enabled: Boolean(els.chkObsEnabled?.checked),
    url: els.obsUrlInput?.value.trim() || 'ws://127.0.0.1:4455',
    playerInputName: els.obsPlayerNameInput?.value.trim() || 'YT Chat TTS Player',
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
      blockedUsers,
      blockedWords,
      stripUrls: Boolean(els.chkStripUrls?.checked),
      ignoreBotCommands: Boolean(els.chkIgnoreCommands?.checked),
      ignoreOwner: Boolean(els.chkIgnoreOwner?.checked),
      readMembersOnly: Boolean(els.chkMembersOnly?.checked),
    },
    obs: obsPatch,
  });

  if (updated) {
    for (const id of SETTINGS_FORM_FIELD_IDS) {
      dirtyFields.delete(id);
    }
    if (els.obsPasswordInput) {
      els.obsPasswordInput.value = '';
    }
    if (els.chkObsClearPassword) {
      els.chkObsClearPassword.checked = false;
    }
    applyConfigToForm(updated, Boolean(updated.hasObsPassword));
  }
});

els.btnPause?.addEventListener('click', () => void sendControl('toggle_pause'));
els.btnSkip?.addEventListener('click', () => void sendControl('skip'));
els.btnClear?.addEventListener('click', () => void sendControl('clear_queue'));
els.btnStreamAudio?.addEventListener('click', () => void sendControl('toggle_stream_audio'));

function connectWs() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws?role=dock`);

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
      case 'queue_update':
        renderQueue(msg.payload.queue, msg.payload.isPaused);
        break;
      case 'chat_message':
        prependFeed(msg.payload);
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
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectWs, 2_000);
  });
}

connectWs();
void loadVoices();
