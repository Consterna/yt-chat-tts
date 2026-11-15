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
  cooldownInput: $('cooldown-input'),
  maxlenInput: $('maxlen-input'),
  blockedUsersInput: $('blocked-users-input'),
  obsUrlInput: $('obs-url-input'),
  obsPasswordInput: $('obs-password-input'),
  obsPlayerNameInput: $('obs-player-name-input'),
  chkTtsEnabled: $('chk-tts-enabled'),
  chkSpeakAuthor: $('chk-speak-author'),
  chkStripUrls: $('chk-strip-urls'),
  chkIgnoreCommands: $('chk-ignore-commands'),
  chkMembersOnly: $('chk-members-only'),
  chkObsEnabled: $('chk-obs-enabled'),
  queueCount: $('queue-count'),
  queueList: $('queue-list'),
  feedList: $('feed-list'),
  toast: $('toast'),
  toastMessage: $('toast-message'),
  toastClose: $('toast-close'),
};

let ws = null;
let reconnectTimer = null;
let toastTimer = null;
let currentVoice = 'es-CO-GonzaloNeural';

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
    els.toast.classList.remove('hidden');
  }
  if (toastTimer) {
    clearTimeout(toastTimer);
  }
  toastTimer = setTimeout(() => {
    try {
      els.toast.hidePopover();
    } catch {
      // Ignore hide failure
    }
  }, 5_000);
}

els.toastClose?.addEventListener('click', () => {
  try {
    els.toast.hidePopover();
  } catch {
    // Ignore hide failure
  }
});

function setPill(el, text, tone) {
  if (!el) return;
  el.textContent = text;
  el.dataset.tone = tone;
}

function sendWs(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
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

function renderQueue(queue, isPaused) {
  if (els.queueCount) {
    els.queueCount.textContent = String(queue.length);
  }
  if (els.statQueued) {
    els.statQueued.textContent = String(queue.length);
  }
  if (els.btnPause) {
    els.btnPause.textContent = isPaused ? 'Reanudar TTS' : 'Pausar TTS';
    els.btnPause.setAttribute('aria-pressed', String(isPaused));
  }
  setPill(els.pillTts, isPaused ? 'TTS: Pausado' : 'TTS: Activo', isPaused ? 'warn' : 'ok');

  if (!els.queueList) return;
  els.queueList.replaceChildren();
  for (const item of queue) {
    els.queueList.appendChild(createMessageNode(item.event, item.spokenText, item.priority));
  }
}

function renderFeed(items) {
  if (!els.feedList) return;
  els.feedList.replaceChildren();
  const reversed = [...items].reverse();
  for (const entry of reversed) {
    els.feedList.appendChild(createFeedNode(entry));
  }
}

function prependFeed(entry) {
  if (!els.feedList) return;
  els.feedList.prepend(createFeedNode(entry));
  while (els.feedList.children.length > 100) {
    els.feedList.lastElementChild?.remove();
  }
}

function createMessageNode(event, bodyText, tagText) {
  const wrap = document.createElement('article');
  wrap.className = 'msg-item';
  wrap.dataset.priority = event.priority;

  const head = document.createElement('div');
  head.className = 'msg-head';

  const author = document.createElement('span');
  author.className = 'msg-author';
  author.textContent = event.amountDisplay
    ? `${event.authorName} (${event.amountDisplay})`
    : event.authorName;

  const meta = document.createElement('span');
  meta.className = 'msg-meta';
  meta.textContent = tagText;

  const body = document.createElement('p');
  body.className = 'msg-body';
  body.textContent = bodyText;

  head.append(author, meta);
  wrap.append(head, body);
  return wrap;
}

function createFeedNode(entry) {
  const statusLabel = entry.reason ? `${entry.status} (${entry.reason})` : entry.status;
  return createMessageNode(entry.event, entry.event.text, statusLabel);
}

function renderStats(stats) {
  if (els.statReceived) els.statReceived.textContent = String(stats.received);
  if (els.statSpoken) els.statSpoken.textContent = String(stats.spoken);
  if (els.statFiltered) els.statFiltered.textContent = String(stats.filtered);
  if (els.statCache) els.statCache.textContent = String(stats.cacheHits);
  if (els.statFallbacks) els.statFallbacks.textContent = String(stats.ttsFallbacks);
}

function applyConfigToForm(config) {
  if (els.targetInput) els.targetInput.value = config.target ?? '';
  if (els.sourceModeSelect) els.sourceModeSelect.value = config.sourceMode ?? 'auto';

  currentVoice = config.tts.voice;
  if (els.voiceSelect && els.voiceSelect.options.length > 0) {
    els.voiceSelect.value = currentVoice;
  }
  if (els.engineModeSelect) els.engineModeSelect.value = config.tts.engineMode;
  if (els.rateInput) els.rateInput.value = config.tts.rate;
  if (els.pitchInput) els.pitchInput.value = config.tts.pitch;

  if (els.cooldownInput) els.cooldownInput.value = String(config.filters.cooldownMs);
  if (els.maxlenInput) els.maxlenInput.value = String(config.filters.maxLength);
  if (els.blockedUsersInput) {
    els.blockedUsersInput.value = config.filters.blockedUsers.join(', ');
  }

  if (els.obsUrlInput) els.obsUrlInput.value = config.obs.url;
  if (els.obsPasswordInput) els.obsPasswordInput.value = config.obs.password;
  if (els.obsPlayerNameInput) els.obsPlayerNameInput.value = config.obs.playerInputName;

  if (els.chkTtsEnabled) els.chkTtsEnabled.checked = Boolean(config.tts.enabled);
  if (els.chkSpeakAuthor) els.chkSpeakAuthor.checked = Boolean(config.tts.speakAuthor);
  if (els.chkStripUrls) els.chkStripUrls.checked = Boolean(config.filters.stripUrls);
  if (els.chkIgnoreCommands)
    els.chkIgnoreCommands.checked = Boolean(config.filters.ignoreBotCommands);
  if (els.chkMembersOnly) els.chkMembersOnly.checked = Boolean(config.filters.readMembersOnly);
  if (els.chkObsEnabled) els.chkObsEnabled.checked = Boolean(config.obs.enabled);
}

function handleSnapshot(snap) {
  applyConfigToForm(snap.config);
  renderSourceStatus(snap.sourceStatus);
  renderObsStatus(snap.obsConnected, snap.obsStreamAudio);
  renderQueue(snap.queue, snap.isPaused);
  renderFeed(snap.recentMessages);
  renderStats(snap.stats);
}

async function patchConfig(patch) {
  const res = await fetch('/api/config', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: 'Error al guardar' }));
    showToast('error', err.error ?? 'Error al guardar configuración');
    return null;
  }
  showToast('info', 'Configuración guardada');
  return res.json();
}

async function refreshHealthBanner() {
  try {
    const res = await fetch('/api/health');
    if (!res.ok) return;
    const health = await res.json();
    if (els.playerBanner) {
      els.playerBanner.classList.toggle('hidden', Number(health.playerCount) > 0);
    }
  } catch {
    // Ignore transient health polling error
  }
}

async function loadVoices() {
  if (!els.voiceSelect) return;
  try {
    const res = await fetch('/api/voices');
    if (!res.ok) return;
    const data = await res.json();
    els.voiceSelect.replaceChildren();
    let foundCurrent = false;
    for (const v of data.voices ?? []) {
      const opt = document.createElement('option');
      opt.value = v.ShortName;
      opt.textContent = `${v.Locale} — ${v.FriendlyName}`;
      if (v.ShortName === currentVoice) {
        foundCurrent = true;
      }
      els.voiceSelect.appendChild(opt);
    }
    if (!foundCurrent && currentVoice) {
      const fallback = document.createElement('option');
      fallback.value = currentVoice;
      fallback.textContent = currentVoice;
      els.voiceSelect.prepend(fallback);
    }
    els.voiceSelect.value = currentVoice;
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

els.sourceForm?.addEventListener('submit', (event) => {
  event.preventDefault();
  void patchConfig({
    target: els.targetInput?.value.trim() ?? '',
    sourceMode: els.sourceModeSelect?.value ?? 'auto',
  });
});

els.testSpeechForm?.addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = els.testTextInput?.value.trim() ?? '';
  await fetch('/api/control/test_speech', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
});

els.settingsForm?.addEventListener('submit', (event) => {
  event.preventDefault();
  const blockedUsers = (els.blockedUsersInput?.value ?? '')
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);

  void patchConfig({
    tts: {
      enabled: Boolean(els.chkTtsEnabled?.checked),
      engineMode: els.engineModeSelect?.value ?? 'auto',
      voice: els.voiceSelect?.value || currentVoice,
      rate: els.rateInput?.value.trim() || '+0%',
      pitch: els.pitchInput?.value.trim() || '+0Hz',
      speakAuthor: Boolean(els.chkSpeakAuthor?.checked),
    },
    filters: {
      cooldownMs: Number(els.cooldownInput?.value ?? 4000),
      maxLength: Number(els.maxlenInput?.value ?? 180),
      blockedUsers,
      stripUrls: Boolean(els.chkStripUrls?.checked),
      ignoreBotCommands: Boolean(els.chkIgnoreCommands?.checked),
      readMembersOnly: Boolean(els.chkMembersOnly?.checked),
    },
    obs: {
      enabled: Boolean(els.chkObsEnabled?.checked),
      url: els.obsUrlInput?.value.trim() || 'ws://127.0.0.1:4455',
      password: els.obsPasswordInput?.value ?? '',
      playerInputName: els.obsPlayerNameInput?.value.trim() || 'YT Chat TTS Player',
    },
  });
});

els.btnPause?.addEventListener('click', () => sendWs({ type: 'toggle_pause' }));
els.btnSkip?.addEventListener('click', () => sendWs({ type: 'skip' }));
els.btnClear?.addEventListener('click', () => sendWs({ type: 'clear_queue' }));
els.btnStreamAudio?.addEventListener('click', () => sendWs({ type: 'toggle_stream_audio' }));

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
        void refreshHealthBanner();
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

  ws.addEventListener('close', () => {
    setPill(els.pillSource, 'Socket: Reconectando...', 'warn');
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectWs, 2_000);
  });
}

void loadVoices().then(() => {
  connectWs();
  setInterval(() => void refreshHealthBanner(), 4_000);
});
