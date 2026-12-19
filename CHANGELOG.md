# Changelog

Todos los cambios notables de este proyecto se documentan en este archivo.

El formato está basado en [Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/),
y este proyecto sigue [Versionado Semántico](https://semver.org/lang/es/).

## [Unreleased]

### Added

- **Cliente Edge TTS nativo (`Sec-MS-GEC` v2):** síntesis neural directa por WebSocket y listado de voces en `/api/voices` con corrección automática de desfase de reloj (`Date` header), timeout extremo a extremo y circuit breaker temporal hacia Windows SAPI5.
- **Worker persistente Windows SAPI5:** proceso PowerShell único por JSONL con selección automática de voz por idioma/cultura, drenado de `stderr` y limpieza con reintentos de archivos `.wav` temporales.
- **Moderación y directos reales en YouTube:** cambio automático de `Top chat` a `Live chat` (`applyFilter('LIVE_CHAT')`), rechazo de VOD/replays (`is_replay`/`!is_live`), soporte de borrados y baneos de moderadores (InnerTube y gRPC) con ventana temporal en memoria, y `SafeSmoothedQueue` para eliminar `TimeoutNaNWarning`.
- **Respaldo gRPC oficial resiliente:** bucle interno ante cierre limpio EOF de `StreamList` reutilizando `client`, `liveChatId` y `nextPageToken`, soporte de `CHAT_ENDED_EVENT`, acumulación de cuota y sonda silenciosa de recuperación a InnerTube.
- **Filtros y panel de control diario (`/dock` y `/player`):** normalización de `@handles` en `blockedUsers` y voz, persistencia de `authorId` en silenciado de 1 clic, opción `ignoreOwner`, eliminación de emojis solo en TTS, `URL_REGEX` ampliado, plantillas limpias para regalos/hitos/SuperChats sin comentario, tarjeta de reproducción activa en `/dock`, aviso de `/player` duplicado, reconexión manual del origen, controles de volumen/cola/emojis/palabras bloqueadas, protección `dirtyFields` y modo transparente `/player?overlay=1`.
- **Seguridad y CI:** redacción estricta de `obs.password` (`hasObsPassword`/`clearPassword`), validación global de `Host` contra DNS rebinding en loopback (IPv4/IPv6), validación estricta de `Origin`/`Sec-Fetch-Site`/`Sec-Fetch-Dest`/`Content-Type: application/json`, CSP sin `'unsafe-inline'`, `LICENSE` MIT y flujo CI en GitHub Actions (Linux y Windows).

### Changed

- Arranque HTTP no bloqueante y carga perezosa de `youtubei.js`, `@grpc/grpc-js` y `@grpc/proto-loader`, reduciendo el consumo base de RAM y el tiempo de arranque.
- Persistencia SQLite WAL con recuperación granular (`recoverStoredConfig`) y parches parciales sin sobrescribir campos omitidos ni pisar objetivos guardados desde `/dock` con `.env`.
- Sincronización bidireccional de monitoreo en OBS (`GetInputAudioMonitorType` + `InputAudioMonitorTypeChanged`), reconciliación real ante errores de `SetInputAudioMonitorType`, `epoch + seq` y comprobación `obs_source_removed` en `obs-scripts/yt-chat-tts-hotkeys.lua`.

### Fixed

- Cierre rápido de servidor y WebSockets colgados (`preClose` + `closeServerWithTimeout`), retención de temporizadores con plazo activo (`test/standalone-timeouts.test.ts`), búfer de `playback_ended` al reconectar `/player` sin re-reproducir frases, popover `#toast` oculto al cerrarse y accesibilidad WCAG AA en todos los estados de `/dock`, `/player` y `/player?overlay=1`.
- Respuesta fresca de `PATCH /api/config` tras efectos secundarios lentos en OBS/YouTube, prevención de envíos superpuestos en `#btn-save-settings` y limpieza por generación de `dirtyFields` para no sobrescribir ediciones o silenciados realizados durante un guardado lento.
- Reintento automático con backoff en objetivos `@handle` y `/channel/UC...` cuando resuelven transitoriamente a una transmisión recién finalizada o repetición (`is_replay`/`!is_live`), manteniendo `FatalSourceError` para `videoId` fijos.
- Captura explícita de promesas en segundo plano en callbacks WebSocket/Runtime/OBS/fuentes para evitar rechazos no controlados (`unhandledRejection`) ante errores transitorios de SQLite o E/S.
- `signal_epoch` distinto entre recargas en el mismo segundo en `obs-scripts/yt-chat-tts-hotkeys.lua` (`os.time()` + `obs.os_gettime_ns()` + contador persistido `signal_epoch_counter`), tiempo límite y cancelación en llamadas RPC de `ObsBridge` (`callWithTimeout`) para evitar bloqueos ante desconexión/parada, y configuración ESLint limpia para `public/**/*.js`.

## [1.0.0] - 2026-11-15

### Added

- Versión inicial del lector de chat de YouTube Live de solo lectura con Fastify v5 + WebSocket, SQLite WAL, fuente híbrida (`InnerTube`, `gRPC` y `--mock-chat`), bus desacoplado `ActionBus`, filtros anti-spam, cola prioritaria, caché LRU de audio, motor TTS con respaldo SAPI5, puente `obs-websocket-js` v5, script Lua de atajos globales y UI dividida (`/dock` y `/player`).
