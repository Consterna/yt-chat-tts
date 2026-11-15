# YT Chat TTS

Lector de chat en vivo de YouTube de **solo lectura** y consumo mínimo de RAM (~35–70 MB en Node.js), con síntesis de voz neural (Microsoft Edge TTS + respaldo offline Windows SAPI5), cola prioritaria anti-spam y puente directo para OBS Studio.

## Características principales

- **Solo lectura (0 riesgo OAuth / 0 spam al chat):** Nunca publica mensajes ni requiere iniciar sesión con tu cuenta de YouTube.
- **Fuente híbrida de YouTube:**
  - **Primario (`InnerTube`):** Lectura continua vía `youtubei.js` con consumo **0 de cuota** de API.
  - **Respaldo oficial (`gRPC`):** Conmutación automática o manual a YouTube Data API v3 `liveChatMessages.streamList` sobre HTTP/2 + gRPC (`proto/stream_list.proto`, 5 unidades de cuota por conexión y reanudación por `next_page_token` cuando configuras `YOUTUBE_API_KEY`).
  - **Simulador (`--mock-chat`):** Emisor determinista local para pruebas rápidas de filtros, voz y UI.
- **Memoria estrictamente acotada para directos largos (8–12 horas):**
  - `RingBuffer` circular fijo de 200 mensajes recientes.
  - Deduplicación O(1) con `BoundedIdSet` limitado a 2,000 IDs.
  - Cola prioritaria acotada (`SuperChat > Miembros > Chat normal`) que descarta mensajes normales antiguos en caso de saturación.
  - Caché LRU en RAM para frases repetidas con tope de entradas y bytes (`120` entradas / `15 MB`).
- **Audio aislado para audífonos y OBS Studio:**
  - **Dock de control (`/dock`):** Interfaz compacta (pausa, saltar, vaciar cola, filtros, voz, botón de enviar al directo).
  - **Reproductor OBS (`/player`):** Fuente de Navegador dedicada con **"Controlar audio vía OBS"**. Por defecto opera en `Monitor Only` (solo tú lo escuchas en audífonos); al activar **"Enviar al directo"** o pulsar la tecla rápida de OBS, el servidor cambia la fuente a `Monitor & Output` mediante OBS WebSocket v5.
  - **Fuera de OBS:** Permite seleccionar salida (`setSinkId`) directamente en Chrome/Edge cuando no se usa dentro de OBS.
- **Atajos globales en juegos (`obs-scripts/yt-chat-tts-hotkeys.lua`):** Script Lua para OBS sin hooks externos de teclado (Pausa/Reanudar, Saltar, Vaciar cola y Enviar al directo).

## Requisitos

- Node.js `>= 24` (usa `node:sqlite` nativo con WAL y `process.loadEnvFile` sin binarios nativos C++).
- Opcional: OBS Studio 28+ con `obs-websocket` v5 habilitado (puerto `4455`).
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

También acepta `@TuCanal` o configurar `YOUTUBE_TARGET` directamente en `/dock` o en `.env`.

## Configuración recomendada en OBS Studio

1. **Dock de control:** `Ver -> Paneles -> Paneles de navegador personalizados`
   - Nombre: `YT Chat TTS Control`
   - URL: `http://127.0.0.1:3200/dock`
2. **Fuente de Navegador (Audio privado/directo):** Añade una **Fuente de navegador** llamada exactamente `YT Chat TTS Player` (o ajusta `OBS_PLAYER_INPUT_NAME`):
   - URL: `http://127.0.0.1:3200/player`
   - Marca **Controlar audio vía OBS**.
   - En **Propiedades de audio avanzadas**, deja la monitorización inicial en **Monitorización solamente (silenciar salida)**.
3. **Atajos globales en OBS:**
   - Menú `Herramientas -> Scripts -> +` y selecciona `obs-scripts/yt-chat-tts-hotkeys.lua`.
   - Asigna tus teclas en `Ajustes -> Atajos` bajo `YT Chat TTS`.

## Extensibilidad por bus de comandos (`ActionBus`)

El módulo `src/shared/action-bus.ts` expone el bus `ActionBus` y la interfaz `ChatActionHandler` para suscribir comandos del chat (`!alerta`, `!marcador`, etc.) de forma desacoplada sin alterar el núcleo de lectura ni la cola TTS.

## Verificación y pruebas

```bash
npm run check   # ESLint + Prettier + TypeScript + Vitest
npm run e2e     # Playwright + @axe-core/playwright (WCAG AA)
```
