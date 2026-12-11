const $ = (id) => document.getElementById(id);

const els = {
  wsPill: $('player-ws-pill'),
  routePill: $('player-route-pill'),
  autoplayBanner: $('autoplay-banner'),
  btnUnlock: $('btn-unlock-audio'),
  nowCard: $('now-playing-card'),
  nowAuthor: $('now-author'),
  nowProvider: $('now-provider'),
  nowText: $('now-text'),
  sinkPanel: $('sink-panel'),
  sinkSelect: $('sink-select'),
  btnRefreshSinks: $('btn-refresh-sinks'),
  audio: $('tts-audio'),
  toast: $('toast'),
  toastMessage: $('toast-message'),
  toastClose: $('toast-close'),
};

function safeGetStorage(key) {
  try {
    return localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function safeSetStorage(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // Ignore storage restriction errors in embedded/private contexts
  }
}

const isOverlayMode = new URLSearchParams(location.search).get('overlay') === '1';
if (isOverlayMode) {
  document.body.classList.add('player-overlay');
}

let ws = null;
let reconnectTimer = null;
let toastTimer = null;
let currentSpeech = null;
let activeAudioItemId = null;
let pendingAutoplaySpeech = null;
let playbackGen = 0;
let currentVolume = 1;
let selectedSinkId = safeGetStorage('yt_chat_tts_sink_id');
let pendingPlaybackReport = null;
let lastCompletedItemId = null;

function hideToast() {
  if (toastTimer) {
    clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (!els.toast) return;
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
  if (isOverlayMode || !els.toast || !els.toastMessage) return;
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

function sendWs(msg) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
    return true;
  }
  return false;
}

function reportPlaybackResult(report) {
  lastCompletedItemId = report.itemId;
  if (sendWs(report)) {
    if (pendingPlaybackReport && pendingPlaybackReport.itemId === report.itemId) {
      pendingPlaybackReport = null;
    }
  } else {
    pendingPlaybackReport = report;
  }
}

function updateRoutePill(streamAudio) {
  if (!els.routePill) return;
  els.routePill.textContent = streamAudio ? 'Directo + Audífonos' : 'Solo Audífonos';
  els.routePill.dataset.tone = streamAudio ? 'warn' : 'ok';
}

function renderNowPlaying(speech) {
  if (!els.nowCard || !els.nowAuthor || !els.nowProvider || !els.nowText) return;
  if (!speech) {
    els.nowCard.dataset.active = 'false';
    els.nowCard.dataset.priority = 'normal';
    els.nowAuthor.textContent = 'En espera';
    els.nowProvider.textContent = 'Sin reproducción activa';
    els.nowText.textContent = 'Esperando mensajes del chat...';
    return;
  }

  const ev = speech.item.event;
  els.nowCard.dataset.active = 'true';
  els.nowCard.dataset.priority = ev.priority;
  els.nowAuthor.textContent = ev.amountDisplay
    ? `${ev.authorName} (${ev.amountDisplay})`
    : ev.authorName;
  els.nowProvider.textContent = `Motor: ${String(speech.provider || 'tts').toUpperCase()}`;
  els.nowText.textContent = speech.item.spokenText;
}

async function applySinkIdIfSupported() {
  if (!els.audio || typeof els.audio.setSinkId !== 'function' || !selectedSinkId) {
    return;
  }
  if (els.audio.sinkId === selectedSinkId) {
    return;
  }
  try {
    await els.audio.setSinkId(selectedSinkId);
  } catch {
    // Sink selection can be restricted in embedded browsers; fall back silently
  }
}

async function playSpeech(speech) {
  if (!els.audio || !speech) return;
  const myGen = ++playbackGen;
  lastCompletedItemId = null;
  pendingPlaybackReport = null;
  currentSpeech = speech;
  activeAudioItemId = null;
  pendingAutoplaySpeech = null;
  els.audio.pause();
  renderNowPlaying(speech);
  await applySinkIdIfSupported();

  if (myGen !== playbackGen || !currentSpeech || currentSpeech.item.id !== speech.item.id) {
    return;
  }

  activeAudioItemId = speech.item.id;
  els.audio.volume = currentVolume;
  els.audio.src = speech.audioUrl;
  try {
    await els.audio.play();
    if (myGen !== playbackGen) {
      return;
    }
    els.autoplayBanner?.classList.add('hidden');
  } catch (err) {
    if (myGen !== playbackGen || (err && err.name === 'AbortError')) {
      return;
    }
    const isBlocked = err && err.name === 'NotAllowedError';
    if (isBlocked) {
      pendingAutoplaySpeech = speech;
      els.autoplayBanner?.classList.remove('hidden');
      return;
    }
    const reason = err instanceof Error ? err.message : 'Error al reproducir audio';
    if (!currentSpeech || currentSpeech.item.id !== speech.item.id) {
      return;
    }
    showToast('warn', reason);
    reportPlaybackResult({ type: 'playback_error', itemId: speech.item.id, reason });
    activeAudioItemId = null;
    currentSpeech = null;
    renderNowPlaying(null);
  }
}

function stopCurrentPlayback(itemId) {
  if (itemId && currentSpeech && currentSpeech.item.id !== itemId) {
    if (itemId === lastCompletedItemId) {
      lastCompletedItemId = null;
    }
    if (pendingPlaybackReport && pendingPlaybackReport.itemId === itemId) {
      pendingPlaybackReport = null;
    }
    return;
  }
  if (!itemId || itemId === lastCompletedItemId) {
    lastCompletedItemId = null;
  }
  if (!itemId || (pendingPlaybackReport && pendingPlaybackReport.itemId === itemId)) {
    pendingPlaybackReport = null;
  }
  playbackGen += 1;
  pendingAutoplaySpeech = null;
  activeAudioItemId = null;
  currentSpeech = null;
  els.autoplayBanner?.classList.add('hidden');
  renderNowPlaying(null);
  if (els.audio) {
    els.audio.pause();
    els.audio.removeAttribute('src');
    els.audio.load();
  }
}

els.audio?.addEventListener('ended', () => {
  const finished = currentSpeech;
  if (!finished || activeAudioItemId !== finished.item.id) {
    return;
  }
  activeAudioItemId = null;
  currentSpeech = null;
  renderNowPlaying(null);
  reportPlaybackResult({ type: 'playback_ended', itemId: finished.item.id });
});

els.audio?.addEventListener('error', () => {
  const failed = currentSpeech;
  if (!failed || activeAudioItemId !== failed.item.id || !els.audio?.getAttribute('src')) return;
  activeAudioItemId = null;
  currentSpeech = null;
  renderNowPlaying(null);
  reportPlaybackResult({
    type: 'playback_error',
    itemId: failed.item.id,
    reason: 'No se pudo decodificar el audio TTS',
  });
});

els.btnUnlock?.addEventListener('click', () => {
  els.autoplayBanner?.classList.add('hidden');
  if (pendingAutoplaySpeech) {
    const retry = pendingAutoplaySpeech;
    pendingAutoplaySpeech = null;
    void playSpeech(retry);
  }
});

async function initSinkSelectorOutsideObs() {
  const isInsideObs = typeof window.obsstudio !== 'undefined';
  if (
    isInsideObs ||
    !els.sinkPanel ||
    !els.sinkSelect ||
    !navigator.mediaDevices?.enumerateDevices ||
    typeof HTMLMediaElement.prototype.setSinkId !== 'function'
  ) {
    return;
  }

  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const outputs = devices.filter((d) => d.kind === 'audiooutput');
    if (outputs.length === 0) return;

    els.sinkPanel.classList.remove('hidden');
    els.sinkSelect.replaceChildren();
    for (const dev of outputs) {
      const opt = document.createElement('option');
      opt.value = dev.deviceId;
      opt.textContent = dev.label || `Salida (${dev.deviceId.slice(0, 8)})`;
      els.sinkSelect.appendChild(opt);
    }
    if (selectedSinkId && outputs.some((dev) => dev.deviceId === selectedSinkId)) {
      els.sinkSelect.value = selectedSinkId;
    }
  } catch {
    // Ignore device enumeration permission denial
  }
}

els.sinkSelect?.addEventListener('change', () => {
  selectedSinkId = els.sinkSelect.value;
  safeSetStorage('yt_chat_tts_sink_id', selectedSinkId);
  void applySinkIdIfSupported();
});

els.btnRefreshSinks?.addEventListener('click', () => {
  void initSinkSelectorOutsideObs();
});

window.addEventListener('obsSourceVisibleChanged', (event) => {
  const visible = Boolean(event?.detail?.visible ?? true);
  if (els.nowCard) {
    els.nowCard.hidden = !visible;
  }
});

function connectWs() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws?role=player`);

  ws.addEventListener('open', () => {
    if (els.wsPill) {
      els.wsPill.textContent = 'Reproductor Conectado';
      els.wsPill.dataset.tone = 'ok';
    }
    if (pendingPlaybackReport && sendWs(pendingPlaybackReport)) {
      pendingPlaybackReport = null;
    }
  });

  ws.addEventListener('message', (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }

    switch (msg.type) {
      case 'snapshot': {
        const snap = msg.payload;
        if (typeof snap.config?.tts?.volume === 'number') {
          currentVolume = Math.min(1, Math.max(0, snap.config.tts.volume));
          if (els.audio) {
            els.audio.volume = currentVolume;
          }
        }
        updateRoutePill(snap.obsStreamAudio);
        if (snap.currentSpeech) {
          if (snap.currentSpeech.item.id === lastCompletedItemId) {
            if (pendingPlaybackReport && sendWs(pendingPlaybackReport)) {
              pendingPlaybackReport = null;
            }
          } else if (!currentSpeech || currentSpeech.item.id !== snap.currentSpeech.item.id) {
            void playSpeech(snap.currentSpeech);
          }
        } else {
          lastCompletedItemId = null;
          pendingPlaybackReport = null;
          if (currentSpeech) {
            stopCurrentPlayback();
          }
        }
        break;
      }
      case 'play_audio':
        if (msg.payload?.item?.id !== lastCompletedItemId) {
          void playSpeech(msg.payload);
        }
        break;
      case 'stop_audio':
        stopCurrentPlayback(msg.payload?.itemId);
        break;
      case 'obs_status':
        updateRoutePill(Boolean(msg.payload?.streamAudio));
        break;
      case 'toast':
        showToast(msg.payload.level, msg.payload.message);
        break;
      default:
        break;
    }
  });

  ws.addEventListener('error', () => {
    if (els.wsPill) {
      els.wsPill.textContent = 'Error de conexión';
      els.wsPill.dataset.tone = 'warn';
    }
  });

  ws.addEventListener('close', () => {
    if (els.wsPill) {
      els.wsPill.textContent = 'Reconectando...';
      els.wsPill.dataset.tone = 'warn';
    }
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectWs, 2_000);
  });
}

void initSinkSelectorOutsideObs();
connectWs();
