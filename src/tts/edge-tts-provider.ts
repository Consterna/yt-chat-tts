import crypto from 'node:crypto';
import type { Communicate } from 'edge-tts-universal';

export interface TtsSynthesisRequest {
  text: string;
  voice: string;
  rate: string;
  pitch: string;
}

export interface TtsSynthesisResult {
  buffer: Buffer;
  mimeType: string;
  provider: 'edge' | 'sapi';
}

export interface TtsSynthesisOptions {
  signal?: AbortSignal;
}

export interface TtsProvider {
  readonly name: 'edge' | 'sapi';
  synthesize(
    request: TtsSynthesisRequest,
    options?: TtsSynthesisOptions,
  ): Promise<TtsSynthesisResult>;
  dispose?(): Promise<void>;
}

export type CommunicateConstructor = typeof Communicate;

export interface EdgeVoiceDescriptor {
  ShortName: string;
  Gender: string;
  Locale: string;
}

export interface EdgeWebSocketMessageEvent {
  data: unknown;
}

export interface EdgeWebSocketCloseEvent {
  code?: number;
  reason?: string;
}

export interface EdgeWebSocketLike {
  binaryType?: string;
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open', listener: () => void): void;
  addEventListener(type: 'message', listener: (ev: EdgeWebSocketMessageEvent) => void): void;
  addEventListener(type: 'error', listener: (ev: unknown) => void): void;
  addEventListener(type: 'close', listener: (ev: EdgeWebSocketCloseEvent) => void): void;
  removeEventListener(type: 'open', listener: () => void): void;
  removeEventListener(type: 'message', listener: (ev: EdgeWebSocketMessageEvent) => void): void;
  removeEventListener(type: 'error', listener: (ev: unknown) => void): void;
  removeEventListener(type: 'close', listener: (ev: EdgeWebSocketCloseEvent) => void): void;
}

export type EdgeWebSocketFactory = (
  url: string,
  headers: Record<string, string>,
) => EdgeWebSocketLike;

const BASE_URL = 'speech.platform.bing.com/consumer/speech/synthesize/readaloud';
const TRUSTED_CLIENT_TOKEN = '6A5AA1D4EAFF4E9FB37E23D68491D6F4';
const WSS_URL = `wss://${BASE_URL}/edge/v1?TrustedClientToken=${TRUSTED_CLIENT_TOKEN}`;
const VOICE_LIST_URL = `https://${BASE_URL}/voices/list?trustedclienttoken=${TRUSTED_CLIENT_TOKEN}`;
const CHROMIUM_FULL_VERSION = '143.0.3650.75';
const CHROMIUM_MAJOR_VERSION = '143';
export const SEC_MS_GEC_VERSION = `2-${CHROMIUM_FULL_VERSION}`;

const WIN_EPOCH_SECONDS = 11_644_473_600n;
const WINDOW_SECONDS = 300n;
const TICKS_PER_SECOND = 10_000_000n;
const CLOCK_SKEW_THRESHOLD_SECONDS = 60;
const CLOCK_SKEW_CHECK_COOLDOWN_MS = 60_000;

const BASE_HEADERS: Record<string, string> = {
  'User-Agent': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${CHROMIUM_MAJOR_VERSION}.0.0.0 Safari/537.36 Edg/${CHROMIUM_MAJOR_VERSION}.0.0.0`,
  'Accept-Language': 'en-US,en;q=0.9',
};

const WSS_HEADERS: Record<string, string> = {
  ...BASE_HEADERS,
  Pragma: 'no-cache',
  'Cache-Control': 'no-cache',
  Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
};

const VOICE_HEADERS: Record<string, string> = {
  ...BASE_HEADERS,
  'Sec-CH-UA': `" Not;A Brand";v="99", "Microsoft Edge";v="${CHROMIUM_MAJOR_VERSION}", "Chromium";v="${CHROMIUM_MAJOR_VERSION}"`,
  'Sec-CH-UA-Mobile': '?0',
  Accept: '*/*',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-Mode': 'cors',
  'Sec-Fetch-Dest': 'empty',
};

// Sec-MS-GEC v2 (CS64 + SHA-256) constants matching Edge Read Aloud client
const SHA256_INITIAL = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
] as const;

const SHA256_STATE = [
  0xfd9fbea2, 0x91243ce7, 0xbe499094, 0xcd2e1e0a, 0x6c006f49, 0x04bd35ab, 0xfeb0a7e4, 0x03effbd2,
] as const;

const SHA256_SCHEDULE = [
  0xeb24bf9e, 0x1558691f, 0xa0c09ee2, 0x0cfa32ba, 0xa622ee8c, 0xd1dd9491, 0xc0dd25a0, 0xf9e70ab6,
  0xf0c31573, 0x7058ce4e, 0x7188e606, 0x00e5ab33, 0xd258b060, 0x72766564,
] as const;

const SHA256_ROUND_CONSTANTS = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
] as const;

const SHA256_ADJUSTMENT = 0xc9dc06a7;
const SHA256_BLOCK_CONSTANTS: readonly number[] = [
  ...SHA256_ROUND_CONSTANTS.slice(0, 14),
  SHA256_ADJUSTMENT,
  ...SHA256_ROUND_CONSTANTS.slice(15),
];
const SHA256_SIGMA0_ADJUSTMENT = 0x059c0b80;
const SHA256_SIGMA1_ADJUSTMENT = 0x000b92c0;

const CS64_COEFFICIENTS: ReadonlyArray<readonly [number, number]> = [
  [0xe82e91b1, 0xb32700d0],
  [0x44de24c6, 0x88dff51d],
  [0x3beb65bc, 0x29514038],
  [0xc89c5933, 0xb328cbdf],
  [0x8d1ec211, 0xd405b4d5],
  [0x314ef5d5, 0x26e55f3c],
  [0xe92491b1, 0x607801c6],
  [0xf0a5b9d5, 0x82b2c1fb],
  [0x06064cf3, 0xfa51a3da],
  [0xda79fa60, 0x207cc464],
  [0xbed20560, 0x3c3c74f3],
  [0x89f9c9f8, 0xd2d14b61],
  [0x35fa38c6, 0xbb04a2c1],
  [0xcb49e3c6, 0xc5626167],
];

const CS64_FACTOR = 0x82893933;
const CS64_ADJUSTMENT0 = 0xf2f90b1a;
const CS64_ADJUSTMENT1 = 0x0b1a0000;

function rotr32(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

function rol16(x: number): number {
  return ((x << 16) | (x >>> 16)) >>> 0;
}

function smallSigma0(x: number): number {
  return (rotr32(x, 7) ^ rotr32(x, 18) ^ (x >>> 3)) >>> 0;
}

function smallSigma1(x: number): number {
  return (rotr32(x, 17) ^ rotr32(x, 19) ^ (x >>> 10)) >>> 0;
}

function bigSigma0(x: number): number {
  return (rotr32(x, 2) ^ rotr32(x, 13) ^ rotr32(x, 22)) >>> 0;
}

function bigSigma1(x: number): number {
  return (rotr32(x, 6) ^ rotr32(x, 11) ^ rotr32(x, 25)) >>> 0;
}

function expandSha256Schedule(words: number[], firstWord = 16): void {
  for (let i = firstWord; i < 64; i += 1) {
    const w2 = words[i - 2] ?? 0;
    const w7 = words[i - 7] ?? 0;
    const w15 = words[i - 15] ?? 0;
    const w16 = words[i - 16] ?? 0;
    words[i] = (smallSigma1(w2) + w7 + smallSigma0(w15) + w16) >>> 0;
  }
}

function runSha256Rounds(
  state: readonly number[],
  words: readonly number[],
  firstRound = 0,
): number[] {
  let a = state[0] ?? 0;
  let b = state[1] ?? 0;
  let c = state[2] ?? 0;
  let d = state[3] ?? 0;
  let e = state[4] ?? 0;
  let f = state[5] ?? 0;
  let g = state[6] ?? 0;
  let h = state[7] ?? 0;
  const constants = firstRound === 14 ? SHA256_BLOCK_CONSTANTS : SHA256_ROUND_CONSTANTS;

  for (let i = firstRound; i < 64; i += 1) {
    const t1 =
      (h + bigSigma1(e) + ((e & f) ^ (~e & g)) + (constants[i] ?? 0) + (words[i] ?? 0)) >>> 0;
    const t2 = (bigSigma0(a) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0;
    h = g;
    g = f;
    f = e;
    e = (d + t1) >>> 0;
    d = c;
    c = b;
    b = a;
    a = (t1 + t2) >>> 0;
  }

  return [a, b, c, d, e, f, g, h];
}

function computeTokenSha256Init(head7: Buffer): number[] {
  const words = new Array<number>(14).fill(0);
  words.push((((head7[0] ?? 0) << 16) | ((head7[1] ?? 0) << 8) | (head7[2] ?? 0)) >>> 0);
  words.push(head7.readUInt32BE(3));

  for (let i = 16; i < 30; i += 1) {
    let val = SHA256_SCHEDULE[i - 16] ?? 0;
    if (i - 2 >= 14) {
      const s1 = smallSigma1(words[i - 2] ?? 0);
      val = (val + (i === 16 ? (s1 ^ SHA256_SIGMA1_ADJUSTMENT) >>> 0 : s1)) >>> 0;
    }
    if (i - 7 >= 14) {
      val = (val + (words[i - 7] ?? 0)) >>> 0;
    }
    if (i - 15 >= 14) {
      const s0 = smallSigma0(words[i - 15] ?? 0);
      val = (val + (i === 29 ? (s0 ^ SHA256_SIGMA0_ADJUSTMENT) >>> 0 : s0)) >>> 0;
    }
    words.push(val >>> 0);
  }

  words.push(
    (smallSigma1(words[28] ?? 0) +
      (words[23] ?? 0) +
      smallSigma0(words[15] ?? 0) +
      (words[14] ?? 0) +
      SHA256_ADJUSTMENT -
      SHA256_ROUND_CONSTANTS[14]) >>>
      0,
  );
  expandSha256Schedule(words, 31);
  const working = runSha256Rounds(SHA256_STATE, words, 14);
  return SHA256_INITIAL.map((x, idx) => (x + (working[idx] ?? 0)) >>> 0);
}

function computeTokenSha256Digest(data: Buffer): Buffer {
  const totalLen = 57 + data.length;
  const zeroPadLen = (((55 - totalLen) % 64) + 64) % 64;
  const tail = data.subarray(7);
  const padded = Buffer.alloc(tail.length + 1 + zeroPadLen + 8);
  tail.copy(padded, 0);
  padded[tail.length] = 0x80;
  padded.writeBigUInt64BE(BigInt(totalLen) * 8n, padded.length - 8);

  let state = computeTokenSha256Init(data.subarray(0, 7));
  for (let offset = 0; offset < padded.length; offset += 64) {
    const words: number[] = [];
    for (let j = 0; j < 16; j += 1) {
      words.push(padded.readUInt32BE(offset + j * 4));
    }
    expandSha256Schedule(words);
    const working = runSha256Rounds(state, words);
    state = state.map((x, idx) => (x + (working[idx] ?? 0)) >>> 0);
  }

  const out = Buffer.alloc(32);
  for (let i = 0; i < 8; i += 1) {
    out.writeUInt32BE(state[i] ?? 0, i * 4);
  }
  return out;
}

function toEvenLe32Words(buf: Buffer): number[] {
  const padLen = (4 - (buf.length % 4)) % 4;
  const padded = padLen > 0 ? Buffer.concat([buf, Buffer.alloc(padLen)]) : buf;
  const words: number[] = [];
  for (let i = 0; i < padded.length; i += 4) {
    words.push(padded.readUInt32LE(i));
  }
  if (words.length % 2 === 1) {
    words.push(0);
  }
  return words;
}

function computeCs64Digest(data: Buffer, digest: Buffer): Buffer {
  const keyA = (digest.readUInt32LE(0) | 1) >>> 0;
  const keyB = (digest.readUInt32LE(4) | 1) >>> 0;
  const factorA = Math.imul(keyA, CS64_FACTOR) >>> 0;
  const factorB = Math.imul(keyB, CS64_FACTOR) >>> 0;

  const terms: number[] = [];
  const offsets: number[] = [];
  for (let i = 0; i < CS64_COEFFICIENTS.length; i += 1) {
    const pair = CS64_COEFFICIENTS[i]!;
    terms.push(Math.imul(pair[0], i % 2 === 0 ? factorA : factorB) >>> 0);
    offsets.push(pair[1] >>> 0);
  }

  const words = toEvenLe32Words(Buffer.concat([Buffer.from([0]), data]));
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? 0;
    let term = Math.imul(word, i % 2 === 0 ? keyA : keyB) >>> 0;
    let offset = Math.imul(rol16(word), i % 2 === 0 ? 0xef0569fb : 0xc31713db) >>> 0;
    if (i === 0) {
      term = (term + Math.imul(CS64_ADJUSTMENT0, factorA)) >>> 0;
      offset = (offset + CS64_ADJUSTMENT1) >>> 0;
    }
    terms.push(term >>> 0);
    offsets.push(offset >>> 0);
  }

  let swapAcc = 0;
  let swapLast = 0;
  let state = 0;
  let acc = 0;
  for (let i = 0; i < terms.length; i += 2) {
    const x = terms[i] ?? 0;
    const y = terms[i + 1] ?? 0;
    const offX = offsets[i] ?? 0;
    const offY = offsets[i + 1] ?? 0;

    let t = rol16((offX + x) >>> 0);
    let q = Math.imul(t, 0x76f50f34) >>> 0;
    swapAcc = (swapAcc + ((Math.imul(rol16(q), 0xc3efea97) + q) >>> 0)) >>> 0;

    t = rol16((offY + y) >>> 0);
    q = Math.imul(t, 0x1881ce3c) >>> 0;
    swapLast = (Math.imul(rol16(q), 0x35bd1ec9) + q) >>> 0;
    swapAcc = (swapAcc + swapLast) >>> 0;

    state = (Math.imul(state, keyA) + x) >>> 0;
    state = Math.imul(rol16(state), 0xcf98b111) >>> 0;
    state = Math.imul(rol16(state), 0x87085b9f) >>> 0;
    state = Math.imul(rol16(state), 0x12ceb96d) >>> 0;
    state = Math.imul(rol16(state), 0x257e1d83) >>> 0;
    acc = (acc + state) >>> 0;

    t = (Math.imul(state, keyB) + y) >>> 0;
    t = Math.imul(rol16(t), 0xa27416f5) >>> 0;
    t = Math.imul(rol16(t), 0xd38396ff) >>> 0;
    state = Math.imul(rol16(Math.imul(rol16(t), 0x7c932b89) >>> 0), 0xbfa49f69) >>> 0;
    acc = (acc + state) >>> 0;
  }

  const out = Buffer.alloc(8);
  out.writeUInt32LE((swapLast ^ state) >>> 0, 0);
  out.writeUInt32LE((swapAcc ^ acc) >>> 0, 4);
  return out;
}

let cachedTokenWindowKey: string | null = null;
let cachedTokenValue: string | null = null;
let clockSkewSeconds = 0;
let lastClockSkewCheckMs = 0;

export function resetEdgeDrmStateForTesting(): void {
  clockSkewSeconds = 0;
  lastClockSkewCheckMs = 0;
  cachedTokenWindowKey = null;
  cachedTokenValue = null;
}

function applyServerDateClockSkew(dateHeader: string | null): boolean {
  if (!dateHeader) {
    return false;
  }
  const serverMs = Date.parse(dateHeader);
  if (!Number.isFinite(serverMs)) {
    return false;
  }
  const effectiveLocalSec = Date.now() / 1000 + clockSkewSeconds;
  const diffSec = serverMs / 1000 - effectiveLocalSec;
  if (Math.abs(diffSec) > CLOCK_SKEW_THRESHOLD_SECONDS) {
    clockSkewSeconds += diffSec;
    cachedTokenWindowKey = null;
    cachedTokenValue = null;
    return true;
  }
  return false;
}

export function generateSecMsGecV2(unixSeconds?: number): string {
  const effectiveSec = unixSeconds ?? Date.now() / 1000 + clockSkewSeconds;
  const winSec = BigInt(Math.floor(effectiveSec)) + WIN_EPOCH_SECONDS;
  const roundedWinSec =
    winSec >= 0n
      ? winSec - (winSec % WINDOW_SECONDS)
      : winSec - (((winSec % WINDOW_SECONDS) + WINDOW_SECONDS) % WINDOW_SECONDS);
  const ticks = roundedWinSec * TICKS_PER_SECOND;
  const key = ticks.toString();

  if (cachedTokenWindowKey === key && cachedTokenValue) {
    return cachedTokenValue;
  }

  const payload = Buffer.from(`${key}${TRUSTED_CLIENT_TOKEN}`, 'ascii');
  const sha256 = computeTokenSha256Digest(payload);
  const cs64 = computeCs64Digest(payload, sha256);
  const token = `${cs64.toString('hex').toUpperCase()}-${sha256.toString('hex').toUpperCase()}`;

  cachedTokenWindowKey = key;
  cachedTokenValue = token;
  return token;
}

function generateMuid(): string {
  return crypto.randomBytes(16).toString('hex').toUpperCase();
}

function generateConnectionId(): string {
  return crypto.randomUUID().replace(/-/g, '');
}

function formatEdgeTimestamp(): string {
  return new Date().toUTCString().replace('GMT', 'GMT+0000 (Coordinated Universal Time)');
}

function removeIncompatibleControlChars(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    const isIncompatible =
      code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f);
    out += isIncompatible ? ' ' : raw[i]!;
  }
  return out;
}

function escapeXml(raw: string): string {
  const cleaned = removeIncompatibleControlChars(raw);
  return cleaned
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function formatEdgeVoiceName(voice: string): string {
  const trimmed = voice.trim();
  if (/^Microsoft Server Speech Text to Speech Voice \(.+,.+\)$/.test(trimmed)) {
    return trimmed;
  }
  const match = /^([a-z]{2,3}(?:-[A-Za-z0-9]+)+)-([^-]+Neural)$/.exec(trimmed);
  if (match) {
    const locale = match[1]!;
    const name = match[2]!;
    return `Microsoft Server Speech Text to Speech Voice (${locale}, ${name})`;
  }
  return trimmed;
}

function buildSsml(request: TtsSynthesisRequest): string {
  const fullVoice = escapeXml(formatEdgeVoiceName(request.voice));
  const escapedPitch = escapeXml(request.pitch);
  const escapedRate = escapeXml(request.rate);
  const escaped = escapeXml(request.text);
  return `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='en-US'><voice name='${fullVoice}'><prosody pitch='${escapedPitch}' rate='${escapedRate}' volume='+0%'>${escaped}</prosody></voice></speak>`;
}

function parseBinaryHeaders(headerSection: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of headerSection.split('\r\n')) {
    const colonIdx = line.indexOf(':');
    if (colonIdx > 0) {
      headers[line.slice(0, colonIdx).trim()] = line.slice(colonIdx + 1).trim();
    }
  }
  return headers;
}

function extractAudioFromBinaryFrame(buf: Buffer): Buffer | null {
  if (buf.byteLength < 2) {
    return null;
  }
  const headerLength = buf.readUInt16BE(0);
  if (headerLength + 2 > buf.byteLength) {
    return null;
  }
  const headers = parseBinaryHeaders(buf.subarray(2, headerLength + 2).toString('utf8'));
  if (headers['Path'] !== 'audio') {
    return null;
  }
  const contentType = headers['Content-Type'];
  if (contentType && contentType !== 'audio/mpeg') {
    return null;
  }
  const audioData = buf.subarray(headerLength + 2);
  return audioData.byteLength > 0 ? audioData : null;
}

function toBufferSync(data: unknown): Buffer | null {
  if (Buffer.isBuffer(data)) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data);
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

function isBlobLike(data: unknown): data is Blob {
  return typeof Blob !== 'undefined' && data instanceof Blob;
}

function defaultWebSocketFactory(url: string, headers: Record<string, string>): EdgeWebSocketLike {
  type NodeWebSocketCtor = new (
    url: string,
    options: { headers: Record<string, string> },
  ) => EdgeWebSocketLike;
  const NodeWS = globalThis.WebSocket as unknown as NodeWebSocketCtor;
  const socket = new NodeWS(url, { headers });
  socket.binaryType = 'arraybuffer';
  return socket;
}

function raceWithAbortSignal<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  createAbortError: () => Error,
): Promise<T> {
  promise.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) {
        return;
      }
      settled = true;
      reject(createAbortError());
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (err) => {
        if (settled) {
          return;
        }
        settled = true;
        signal.removeEventListener('abort', onAbort);
        reject(err);
      },
    );
  });
}

export async function listEdgeVoices(options?: {
  timeoutMs?: number;
  fetchFn?: typeof fetch;
}): Promise<EdgeVoiceDescriptor[]> {
  const timeoutMs = options?.timeoutMs ?? 4_000;
  const fetchFn = options?.fetchFn ?? fetch;

  const controller = new AbortController();
  const timer =
    timeoutMs > 0 && Number.isFinite(timeoutMs)
      ? setTimeout(() => controller.abort(), timeoutMs)
      : undefined;

  const createTimeoutError = (): Error => {
    const err = new Error(`Edge voices list timeout tras ${timeoutMs}ms`);
    err.name = 'TimeoutError';
    return err;
  };

  const requestOnce = async (): Promise<Response> => {
    const url = `${VOICE_LIST_URL}&Sec-MS-GEC=${generateSecMsGecV2()}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}`;
    return raceWithAbortSignal(
      fetchFn(url, {
        headers: {
          ...VOICE_HEADERS,
          Cookie: `muid=${generateMuid()};`,
        },
        signal: controller.signal,
      }),
      controller.signal,
      createTimeoutError,
    );
  };

  try {
    let res = await requestOnce();
    if (res.status === 403 && applyServerDateClockSkew(res.headers.get('date'))) {
      res = await requestOnce();
    }
    if (!res.ok) {
      throw new Error(`Edge voices list HTTP ${res.status}`);
    }
    const data = (await raceWithAbortSignal(
      res.json(),
      controller.signal,
      createTimeoutError,
    )) as unknown;
    if (!Array.isArray(data)) {
      return [];
    }
    return data.filter(
      (item): item is EdgeVoiceDescriptor =>
        Boolean(item) &&
        typeof (item as EdgeVoiceDescriptor).ShortName === 'string' &&
        typeof (item as EdgeVoiceDescriptor).Locale === 'string',
    );
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

let cachedCommunicateModule: { Communicate: CommunicateConstructor } | null = null;

export async function getCommunicateClass(): Promise<CommunicateConstructor> {
  if (!cachedCommunicateModule) {
    try {
      const mod = await import('edge-tts-universal');
      cachedCommunicateModule = {
        Communicate: mod.Communicate as unknown as CommunicateConstructor,
      };
    } catch (err) {
      cachedCommunicateModule = null;
      throw err;
    }
  }
  return cachedCommunicateModule.Communicate;
}

export function setCommunicateModuleForTesting(
  mod: { Communicate: CommunicateConstructor } | null,
): void {
  cachedCommunicateModule = mod;
}

export interface EdgeTtsProviderOptions {
  timeoutMs?: number;
  communicateClass?: CommunicateConstructor;
  webSocketFactory?: EdgeWebSocketFactory;
  fetchFn?: typeof fetch;
}

class HandshakeError extends Error {
  readonly isHandshakeError = true;
  constructor(message: string) {
    super(message);
    this.name = 'HandshakeError';
  }
}

export class EdgeTtsProvider implements TtsProvider {
  readonly name = 'edge' as const;
  private readonly timeoutMs: number;
  private readonly communicateClass?: CommunicateConstructor;
  private readonly webSocketFactory: EdgeWebSocketFactory;
  private readonly fetchFn: typeof fetch;

  constructor(options: number | EdgeTtsProviderOptions = 8_000) {
    if (typeof options === 'number') {
      this.timeoutMs = options;
      this.webSocketFactory = defaultWebSocketFactory;
      this.fetchFn = fetch;
    } else {
      this.timeoutMs = options.timeoutMs ?? 8_000;
      this.communicateClass = options.communicateClass;
      this.webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
      this.fetchFn = options.fetchFn ?? fetch;
    }
  }

  async synthesize(
    request: TtsSynthesisRequest,
    options?: TtsSynthesisOptions,
  ): Promise<TtsSynthesisResult> {
    if (options?.signal?.aborted) {
      const abortErr = new Error('Operación de síntesis TTS abortada');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const injectedClass = this.communicateClass ?? cachedCommunicateModule?.Communicate;
    if (injectedClass) {
      return this.synthesizeViaCommunicateClass(injectedClass, request, options);
    }

    const hasDeadline = this.timeoutMs > 0 && Number.isFinite(this.timeoutMs);
    const deadlineMs = hasDeadline ? Date.now() + this.timeoutMs : Infinity;

    try {
      return await this.synthesizeViaWebSocket(request, options, deadlineMs);
    } catch (err: unknown) {
      if (
        err instanceof HandshakeError &&
        !options?.signal?.aborted &&
        (await this.trySyncClockSkew(options?.signal, deadlineMs))
      ) {
        return this.synthesizeViaWebSocket(request, options, deadlineMs);
      }
      if (options?.signal?.aborted) {
        const abortErr = new Error('Operación de síntesis TTS abortada');
        abortErr.name = 'AbortError';
        throw abortErr;
      }
      throw err;
    }
  }

  private async trySyncClockSkew(
    externalSignal: AbortSignal | undefined,
    deadlineMs: number,
  ): Promise<boolean> {
    if (externalSignal?.aborted) {
      return false;
    }
    const now = Date.now();
    if (lastClockSkewCheckMs > 0 && now - lastClockSkewCheckMs < CLOCK_SKEW_CHECK_COOLDOWN_MS) {
      return false;
    }
    const remainingMs = Number.isFinite(deadlineMs) ? deadlineMs - now : this.timeoutMs;
    if (Number.isFinite(deadlineMs) && remainingMs <= 100) {
      return false;
    }
    lastClockSkewCheckMs = now;
    const probeTimeoutMs =
      remainingMs > 0 && Number.isFinite(remainingMs) ? Math.min(1_500, remainingMs) : 1_500;
    const probeAbort = new AbortController();
    const onExternalAbort = () => probeAbort.abort();
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
    const timer = setTimeout(() => probeAbort.abort(), probeTimeoutMs);

    try {
      const res = await raceWithAbortSignal(
        this.fetchFn(VOICE_LIST_URL, {
          method: 'HEAD',
          headers: VOICE_HEADERS,
          signal: probeAbort.signal,
        }),
        probeAbort.signal,
        () => {
          const err = new Error(`Edge clock-skew probe timeout tras ${probeTimeoutMs}ms`);
          err.name = 'TimeoutError';
          return err;
        },
      );
      return applyServerDateClockSkew(res.headers.get('date'));
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
      externalSignal?.removeEventListener('abort', onExternalAbort);
    }
  }

  private async synthesizeViaWebSocket(
    request: TtsSynthesisRequest,
    options?: TtsSynthesisOptions,
    deadlineMs = Infinity,
  ): Promise<TtsSynthesisResult> {
    if (options?.signal?.aborted) {
      const abortErr = new Error('Operación de síntesis TTS abortada');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const effectiveTimeoutMs = Number.isFinite(deadlineMs)
      ? Math.max(1, deadlineMs - Date.now())
      : this.timeoutMs;

    const token = generateSecMsGecV2();
    const url = `${WSS_URL}&Sec-MS-GEC=${token}&Sec-MS-GEC-Version=${SEC_MS_GEC_VERSION}&ConnectionId=${generateConnectionId()}`;
    const headers: Record<string, string> = {
      ...WSS_HEADERS,
      Cookie: `muid=${generateMuid()};`,
    };

    const ws = this.webSocketFactory(url, headers);
    const chunks: Buffer[] = [];
    let pendingBlobs: Promise<void> = Promise.resolve();
    let hasPendingBlobs = false;
    let opened = false;
    let turnEnded = false;
    let settled = false;

    const buffer = await new Promise<Buffer>((resolve, reject) => {
      let timeoutId: ReturnType<typeof setTimeout> | undefined;

      const cleanup = (shouldClose: boolean) => {
        if (timeoutId !== undefined) {
          clearTimeout(timeoutId);
          timeoutId = undefined;
        }
        options?.signal?.removeEventListener('abort', onAbort);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('message', onMessage);
        ws.removeEventListener('error', onError);
        ws.removeEventListener('close', onClose);
        if (shouldClose) {
          try {
            ws.close();
          } catch {
            // Ignore socket close failures during teardown
          }
        }
      };

      const finishResolve = (audio: Buffer) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup(true);
        resolve(audio);
      };

      const finishReject = (err: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup(true);
        reject(err);
      };

      const onAbort = () => {
        const abortErr = new Error('Operación de síntesis TTS abortada');
        abortErr.name = 'AbortError';
        finishReject(abortErr);
      };

      const onOpen = () => {
        if (settled) {
          return;
        }
        opened = true;
        try {
          const ts = formatEdgeTimestamp();
          ws.send(
            `X-Timestamp:${ts}\r\n` +
              'Content-Type:application/json; charset=utf-8\r\n' +
              'Path:speech.config\r\n\r\n' +
              '{"context":{"synthesis":{"audio":{"metadataoptions":{"sentenceBoundaryEnabled":"false","wordBoundaryEnabled":"false"},"outputFormat":"audio-24khz-48kbitrate-mono-mp3"}}}}\r\n',
          );
          const reqId = generateConnectionId();
          const ssml = buildSsml(request);
          ws.send(
            `X-RequestId:${reqId}\r\n` +
              'Content-Type:application/ssml+xml\r\n' +
              `X-Timestamp:${ts}Z\r\n` +
              'Path:ssml\r\n\r\n' +
              ssml,
          );
        } catch (err) {
          finishReject(err instanceof Error ? err : new Error(String(err)));
        }
      };

      const finalizeAudio = () => {
        turnEnded = true;
        const complete = () => {
          if (settled) {
            return;
          }
          const combined = Buffer.concat(chunks);
          if (combined.byteLength === 0) {
            finishReject(new Error('Edge TTS no devolvió bytes de audio'));
          } else {
            finishResolve(combined);
          }
        };
        if (!hasPendingBlobs) {
          complete();
          return;
        }
        void pendingBlobs.then(complete);
      };

      const onMessage = (ev: EdgeWebSocketMessageEvent) => {
        if (settled) {
          return;
        }
        if (typeof ev.data === 'string') {
          if (ev.data.includes('Path:turn.end')) {
            finalizeAudio();
          }
          return;
        }

        const syncBuf = toBufferSync(ev.data);
        if (syncBuf) {
          const audio = extractAudioFromBinaryFrame(syncBuf);
          if (audio) {
            chunks.push(audio);
          }
          return;
        }

        if (isBlobLike(ev.data)) {
          hasPendingBlobs = true;
          const blob = ev.data;
          pendingBlobs = pendingBlobs
            .then(() => blob.arrayBuffer())
            .then((ab) => {
              if (settled) {
                return;
              }
              const audio = extractAudioFromBinaryFrame(Buffer.from(ab));
              if (audio) {
                chunks.push(audio);
              }
            })
            .catch(() => undefined);
        }
      };

      const onError = (ev: unknown) => {
        if (settled || turnEnded) {
          return;
        }
        const detail =
          (ev as { message?: string; error?: { message?: string } })?.error?.message ||
          (ev as { message?: string })?.message ||
          '';
        if (!opened) {
          finishReject(
            new HandshakeError(
              detail
                ? `Error en handshake WebSocket de Edge TTS: ${detail}`
                : 'Error en handshake WebSocket de Edge TTS (posible 403/red)',
            ),
          );
        } else {
          finishReject(
            new Error(
              detail ? `Error WebSocket de Edge TTS: ${detail}` : 'Error WebSocket de Edge TTS',
            ),
          );
        }
      };

      const onClose = (ev: EdgeWebSocketCloseEvent) => {
        if (settled || turnEnded) {
          return;
        }
        const code = ev?.code ?? 0;
        const reason = ev?.reason ? ` (${ev.reason})` : '';
        if (!opened) {
          finishReject(
            new HandshakeError(
              `Conexión WebSocket de Edge TTS rechazada antes de abrir (código ${code})${reason}`,
            ),
          );
          return;
        }
        const evaluateClose = () => {
          if (settled || turnEnded) {
            return;
          }
          const combined = Buffer.concat(chunks);
          if (combined.byteLength > 0 && code === 1000) {
            finishResolve(combined);
          } else {
            finishReject(
              new Error(
                `Conexión WebSocket de Edge TTS cerrada prematuramente (código ${code})${reason}`,
              ),
            );
          }
        };
        if (hasPendingBlobs && code === 1000) {
          void pendingBlobs.then(evaluateClose);
        } else {
          evaluateClose();
        }
      };

      ws.addEventListener('open', onOpen);
      ws.addEventListener('message', onMessage);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);

      if (options?.signal) {
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      if (effectiveTimeoutMs > 0 && Number.isFinite(effectiveTimeoutMs)) {
        timeoutId = setTimeout(() => {
          const err = new Error(`Edge TTS timeout tras ${this.timeoutMs}ms`);
          err.name = 'TimeoutError';
          finishReject(err);
        }, effectiveTimeoutMs);
      }
    });

    return {
      buffer,
      mimeType: 'audio/mpeg',
      provider: 'edge',
    };
  }

  private async synthesizeViaCommunicateClass(
    CommunicateCtor: CommunicateConstructor,
    request: TtsSynthesisRequest,
    options?: TtsSynthesisOptions,
  ): Promise<TtsSynthesisResult> {
    if (options?.signal?.aborted) {
      const abortErr = new Error('Operación de síntesis TTS abortada');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const communicate = new CommunicateCtor(request.text, {
      voice: request.voice,
      rate: request.rate,
      pitch: request.pitch,
      volume: '+0%',
      connectionTimeout: this.timeoutMs,
    });

    const stream = communicate.stream();
    const iterator = stream[Symbol.asyncIterator]();

    let timeoutId: NodeJS.Timeout | undefined;
    let removeSignalListener: (() => void) | undefined;

    let rejectCancel: ((err: Error) => void) | undefined;
    const cancelPromise = new Promise<never>((_, reject) => {
      rejectCancel = reject;
    });
    cancelPromise.catch(() => undefined);

    if (options?.signal) {
      const onAbort = () => {
        const err = new Error('Operación de síntesis TTS abortada');
        err.name = 'AbortError';
        rejectCancel?.(err);
      };
      if (options.signal.aborted) {
        onAbort();
      } else {
        options.signal.addEventListener('abort', onAbort, { once: true });
        removeSignalListener = () => options.signal?.removeEventListener('abort', onAbort);
      }
    }

    if (this.timeoutMs > 0 && Number.isFinite(this.timeoutMs)) {
      timeoutId = setTimeout(() => {
        const err = new Error(`Edge TTS timeout tras ${this.timeoutMs}ms`);
        err.name = 'TimeoutError';
        rejectCancel?.(err);
      }, this.timeoutMs);
    }

    const chunks: Buffer[] = [];

    try {
      while (true) {
        const nextPromise = iterator.next();
        nextPromise.catch(() => undefined);

        const step = await Promise.race([nextPromise, cancelPromise]);
        if (step.done) {
          break;
        }

        const chunk = step.value;
        if (chunk && chunk.type === 'audio' && chunk.data) {
          chunks.push(Buffer.from(chunk.data));
        }
      }
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
      removeSignalListener?.();
      try {
        const returnPromise = iterator.return?.(undefined);
        if (returnPromise && typeof returnPromise.catch === 'function') {
          returnPromise.catch(() => undefined);
        }
      } catch {
        // Non-blocking cleanup
      }
    }

    const buffer = Buffer.concat(chunks);
    if (buffer.byteLength === 0) {
      throw new Error('Edge TTS no devolvió bytes de audio');
    }

    return {
      buffer,
      mimeType: 'audio/mpeg',
      provider: 'edge',
    };
  }

  async dispose(): Promise<void> {
    // EdgeTtsProvider holds no persistent process
  }
}
