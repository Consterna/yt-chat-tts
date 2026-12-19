# YT Chat TTS

Lector de chat en vivo de YouTube de **solo lectura** y bajo consumo de RAM en Node.js (carga perezosa de conectores, ~70–95 MB RSS en reposo), con síntesis de voz neural (Microsoft Edge TTS nativo + respaldo offline Windows SAPI5), cola prioritaria anti-spam y puente directo para OBS Studio.

## Características principales

- **Solo lectura (0 riesgo OAuth / 0 spam al chat):** Nunca publica mensajes ni requiere iniciar sesión con tu cuenta de YouTube.
- **Fuente híbrida de YouTube:**
  - **Primario (`InnerTube`):** Lectura continua vía `youtubei.js` con consumo **0 de cuota** de API, selección automática de `LIVE_CHAT` (todos los mensajes), filtrado de backlog inicial, detección de VOD/replays y soporte en tiempo real para borrado/baneo de moderadores (`MarkChatItemAsDeletedAction`, `RemoveChatItemAction`, `MarkChatItemsByAuthorAsDeletedAction`, `RemoveChatItemByAuthorAction`).
  - **Respaldo oficial (`gRPC`):** Conmutación automática o manual a YouTube Data API v3 `liveChatMessages.streamList` sobre HTTP/2 + gRPC (`proto/stream_list.proto`, `5` unidades de cuota por apertura de `StreamList`; como YouTube cierra el stream con EOF cada ~10 s, el respaldo sostenido consume **~1,800 unidades de cuota/hora**, es decir ~5.5 h sobre la cuota gratuita diaria por defecto de 10,000 unidades), reanudación por `next_page_token`, moderación y recuperación silenciosa a InnerTube cuando vuelve a estar disponible.
  - **Formatos aceptados:** Video ID (11 caracteres), URLs `watch?v=...`, `youtu.be/...`, `/live/...`, `/shorts/...`, `/embed/...`, `studio.youtube.com/video/...`, `@handle`, `/channel/UC...`, `UC...` y `liveChatId` (directo a gRPC con `YOUTUBE_API_KEY`).
  - **Simulador (`--mock-chat`):** Emisor determinista local en memoria (`:memory:`) para pruebas rápidas de filtros, voz y UI sin tocar tu base SQLite real.
- **Síntesis de voz resistente a fallos:**
  - **Primario (`Edge TTS`):** Protocolo WebSocket directo con `Sec-MS-GEC` v2 y corrección automática de desfase de reloj del sistema.
  - **Respaldo offline (`Windows SAPI5`):** Worker persistente en PowerShell por JSONL (sin reiniciar proceso por mensaje) con selección automática de voz por idioma/cultura y _circuit breaker_ temporal ante caídas de red.
- **Memoria estrictamente acotada para directos largos (8–12 horas):**
  - `RingBuffer` circular fijo de 200 mensajes recientes.
  - Deduplicación O(1) con `BoundedIdSet` limitado a 2,000 IDs.
  - Cola prioritaria acotada (`SuperChat > Miembros > Chat normal`) que descarta mensajes normales antiguos en caso de saturación.
  - Caché LRU en RAM para frases repetidas con tope de entradas y bytes (`120` entradas / `15 MB`) y fijado (_pinning_) del audio en reproducción.
- **Audio aislado para audífonos y OBS Studio:**
  - **Dock de control (`/dock`):** Interfaz compacta (380 px sin desborde) con estado **Leyendo ahora**, silenciado de usuario en 1 clic con purga inmediata de cola, pausa, saltar, vaciar cola, reconexión directa, alerta de reproductor faltante o duplicado (prevención de eco), volumen TTS, palabras/usuarios bloqueados, `ignoreOwner`, filtros anti-spam y ajustes OBS.
  - **Reproductor OBS (`/player`):** Fuente de Navegador dedicada con **"Controlar audio vía OBS"**. Por defecto opera en `Monitor Only` (solo tú lo escuchas en audífonos); al activar **"Enviar al directo"** o pulsar la tecla rápida de OBS, el servidor cambia la fuente a `Monitor & Output` mediante OBS WebSocket v5 y sincroniza cambios hechos directamente en OBS (`InputAudioMonitorTypeChanged`).
  - **Modo subtítulo transparente en OBS (`/player?overlay=1`):** Oculta la barra superior y solo muestra la tarjeta del mensaje mientras hay audio activo.
  - **Fuera de OBS:** Permite seleccionar dispositivo de salida (`setSinkId`) directamente en Chrome/Edge cuando no se usa dentro de OBS.
- **Atajos globales en juegos (`obs-scripts/yt-chat-tts-hotkeys.lua`):** Script Lua para OBS sin hooks externos de teclado (Pausa/Reanudar, Saltar, Vaciar cola y Enviar al directo).
- **Seguridad local por defecto:** Escucha en `127.0.0.1`, valida encabezados `Host`, `Origin`, `Sec-Fetch-Site` y `Content-Type`, aplica CSP estricta y nunca expone `obs.password` en respuestas HTTP/WS (`hasObsPassword`).

## Requisitos

- Node.js `>= 24` (usa `node:sqlite` nativo con WAL y `process.loadEnvFile` sin binarios nativos C++).
- Opcional: **OBS Studio 30.1+** con `obs-websocket` v5.4.0+ habilitado (puerto `4455`; requerido para el evento `InputSettingsChanged` de los atajos Lua).
- Opcional: `YOUTUBE_API_KEY` para habilitar el respaldo gRPC oficial.

## Instalación y ejecución rápida

```bash
npm install
cp .env.example .env
npm run build
```

### Modo desarrollo con chat simulado (sin directo activo)

```bash
npm run dev:mock
```

Abre:

- Panel de control: `http://127.0.0.1:3200/dock`
- Reproductor de audio: `http://127.0.0.1:3200/player`

### Modo directo real de YouTube

```bash
npm run start -- --target "https://www.youtube.com/watch?v=TU_VIDEO_ID"
```

También acepta URLs de YouTube Studio, `@TuCanal`, `/channel/UC...`, o configurar `YOUTUBE_TARGET` directamente en `/dock` o en `.env`.

### Opciones CLI y variables de entorno

| Opción CLI / Variable                              | Por defecto                                 | Descripción                                                                                  |
| -------------------------------------------------- | ------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `--port` / `PORT`                                  | `3200`                                      | Puerto HTTP/WS (`1–65535`).                                                                  |
| `--host` / `HOST`                                  | `127.0.0.1`                                 | Interfaz de escucha local.                                                                   |
| `--target` / `YOUTUBE_TARGET`                      | _(vacío)_                                   | URL, Video ID, `@handle`, `UC...` o `liveChatId`. `--target` actualiza el objetivo guardado. |
| `--mock-chat`                                      | `false`                                     | Inicia en modo simulado con SQLite en memoria (`:memory:`).                                  |
| `DATA_DIR`                                         | `./data`                                    | Carpeta donde se persiste `yt-chat-tts.sqlite`.                                              |
| `YOUTUBE_API_KEY`                                  | _(vacío)_                                   | Clave de YouTube Data API v3 para respaldo gRPC oficial.                                     |
| `OBS_WS_URL`, `OBS_WS_PASSWORD`                    | `ws://127.0.0.1:4455`                       | Conexión a OBS WebSocket v5 (la contraseña se almacena redactada en API/UI).                 |
| `OBS_PLAYER_INPUT_NAME`, `OBS_SIGNAL_INPUT_NAME`   | `YT Chat TTS Player`, `YT Chat TTS Signal`  | Nombres de las fuentes de reproducción y señal de hotkeys en OBS.                            |
| `TTS_VOICE`, `TTS_RATE`, `TTS_PITCH`, `TTS_VOLUME` | `es-CO-GonzaloNeural`, `+0%`, `+0Hz`, `1.0` | Valores iniciales de voz al crear la base de datos por primera vez.                          |

> **Nota:** `YOUTUBE_TARGET`, `OBS_*` y `TTS_*` del archivo `.env` inicializan la configuración la primera vez que se crea `yt-chat-tts.sqlite`; después se gestionan desde `/dock` (excepto `PORT`, `HOST`, `DATA_DIR`, `YOUTUBE_API_KEY` y el flag explícito `--target`, que aplican en cada arranque).

## Configuración recomendada en OBS Studio

1. **Dock de control:** `Ver -> Paneles -> Paneles de navegador personalizados`
   - Nombre: `YT Chat TTS Control`
   - URL: `http://127.0.0.1:3200/dock`
2. **Fuente de Navegador (Audio privado/directo):** Añade una **Fuente de navegador** llamada exactamente `YT Chat TTS Player` (o ajusta `OBS_PLAYER_INPUT_NAME` / el campo en `/dock`):
   - URL: `http://127.0.0.1:3200/player` (o `http://127.0.0.1:3200/player?overlay=1` si quieres mostrar solo los mensajes activos como subtítulo transparente).
   - Marca **Controlar audio vía OBS**.
   - Colócala en una **escena anidada compartida** (o reutilízala en todas tus escenas con **Añadir existente**) para evitar instancias duplicadas o cortes al cambiar de escena.
   - Mantén **desmarcadas** las opciones **"Apagar fuente cuando no sea visible"** (_Shutdown source when not visible_) y **"Actualizar navegador cuando la escena se active"** (_Refresh browser when scene becomes active_) para que el audio no se interrumpa ni se reconecte al alternar escenas.
   - En **Propiedades de audio avanzadas**, deja la monitorización inicial en **Monitorización solamente (silenciar salida)**.
3. **Atajos globales en OBS:**
   - Menú `Herramientas -> Scripts -> +` y selecciona `obs-scripts/yt-chat-tts-hotkeys.lua`.
   - Asigna tus teclas en `Ajustes -> Atajos` bajo `YT Chat TTS`.

## Extensibilidad por bus de comandos (`ActionBus`)

El módulo `src/shared/action-bus.ts` expone el bus `ActionBus` y la interfaz `ChatActionHandler` para suscribir comandos del chat (`!alerta`, `!marcador`, etc.) de forma desacoplada sin alterar el núcleo de lectura ni la cola TTS.

## Verificación y pruebas

```bash
npm run build   # Compila TypeScript en dist/
npm run check   # ESLint + Prettier + TypeScript + Vitest
npm run e2e     # Playwright + @axe-core/playwright (WCAG AA)
```
