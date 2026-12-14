import {
  type APIConnectOptions,
  APIConnectionError,
  APIStatusError,
  APITimeoutError,
  AudioByteStream,
  type AudioBuffer,
  DEFAULT_API_CONNECT_OPTIONS,
  type LanguageCode,
  log,
  mergeFrames,
  normalizeLanguage,
  stt,
} from '@livekit/agents';
import { type RawData, WebSocket } from 'ws';
import {
  DEFAULT_BASE_URL,
  raiseForStatus,
  resolveApiKey,
  retryAfterMs,
  sleep,
  wsUrl,
} from './api.js';
import { type Keyterm, NIGERIAN_LANGUAGES, type STTDomain, type STTFormat } from './models.js';
import { encodeWav } from './wav.js';

const END_MESSAGE = JSON.stringify({ event: 'end' });
const RECONNECT_STATUS = new Set([408, 413, 502, 504]);
const REPLAY_STATUS = new Set([502, 504]);
const REPLAY_SECONDS = 30;
const DRAIN_QUIET_MS = 2_000;
const RECOGNIZE_TIMEOUT_MS = 60_000;

export interface STTOptions {
  /** Optional. Plotweaver detects yo, ha, ig, pcm and en itself. Required for the beta languages in `recognize()`. */
  language?: string;
  /** Sample rate of the audio sent, 8000 to 48000. Default 16000. */
  sampleRate: number;
  /** Pause that ends a sentence, 200 to 5000 ms. Default 700. */
  endpointMs: number;
  /** `'medical'` adds drug names, Nigerian brands, lab tests and prescription short forms. */
  domain?: STTDomain;
  /** `'smart'` writes numbers, money and dates as digits; `'verbatim'` writes them as said. Default `'smart'`. */
  format: STTFormat;
  /** Words the audio may contain, such as product, brand or place names. */
  keyterms: Keyterm[];
  /** Defaults to the `PLOTWEAVER_API_KEY` environment variable. */
  apiKey?: string;
  baseUrl: string;
}

interface ResolvedSTTOptions extends STTOptions {
  apiKey: string;
}

type LiveOptions = Partial<Pick<STTOptions, 'domain' | 'format' | 'keyterms'>>;

interface PlotweaverTranscript {
  request_id?: string;
  text?: string;
  start_s?: number;
  end_s?: number;
  language?: string | null;
  detected_language?: string | null;
  languages?: string[];
  languages_detected?: string[];
}

function speechData(payload: PlotweaverTranscript, fallback?: string, offset = 0): stt.SpeechData {
  const detected = payload.language ?? payload.detected_language ?? fallback ?? 'en';
  const heard = payload.languages ?? payload.languages_detected ?? [];
  return {
    language: normalizeLanguage(detected),
    text: payload.text ?? '',
    startTime: (payload.start_s ?? 0) + offset,
    endTime: (payload.end_s ?? 0) + offset,
    confidence: 0,
    ...(heard.length
      ? { sourceLanguages: heard.map((code): LanguageCode => normalizeLanguage(code)) }
      : {}),
  };
}

export class STT extends stt.STT {
  #opts: ResolvedSTTOptions;
  #streams = new Set<SpeechStream>();
  label = 'plotweaver.STT';

  /**
   * Plotweaver speech-to-text on STORM ASR 2.0.
   *
   * Streams in Yoruba, Hausa, Igbo, Nigerian Pidgin and Nigerian English, including speech that
   * switches between them. The language is detected for you; every transcript reports the
   * languages heard.
   */
  constructor(opts: Partial<STTOptions> = {}) {
    super({ streaming: true, interimResults: true, alignedTranscript: false, manualFlush: true });
    const sampleRate = opts.sampleRate ?? 16_000;
    const endpointMs = opts.endpointMs ?? 700;
    if (sampleRate < 8_000 || sampleRate > 48_000) {
      throw new RangeError('sampleRate must be between 8000 and 48000');
    }
    if (endpointMs < 200 || endpointMs > 5_000) {
      throw new RangeError('endpointMs must be between 200 and 5000');
    }
    this.#opts = {
      ...opts,
      language: opts.language ? normalizeLanguage(opts.language) : undefined,
      sampleRate,
      endpointMs,
      format: opts.format ?? 'smart',
      keyterms: [...(opts.keyterms ?? [])],
      baseUrl: (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, ''),
      apiKey: resolveApiKey(opts.apiKey),
    };
  }

  get model(): string {
    return 'storm-asr-2.0';
  }

  get provider(): string {
    return 'Plotweaver';
  }

  /** @internal */
  get options(): ResolvedSTTOptions {
    return this.#opts;
  }

  protected async _recognize(
    buffer: AudioBuffer,
    abortSignal?: AbortSignal,
  ): Promise<stt.SpeechEvent> {
    const opts = this.#opts;
    const form = new FormData();
    form.append(
      'file',
      new Blob([new Uint8Array(encodeWav(mergeFrames(buffer)))], { type: 'audio/wav' }),
      'audio.wav',
    );
    form.append('format', opts.format);
    if (opts.language) form.append('language', opts.language);
    if (opts.domain) form.append('domain', opts.domain);
    if (opts.keyterms.length) form.append('keyterms', JSON.stringify(opts.keyterms));

    const timeout = AbortSignal.timeout(RECOGNIZE_TIMEOUT_MS);
    let resp: Response;
    try {
      resp = await fetch(`${opts.baseUrl}/transcriptions`, {
        method: 'POST',
        headers: { 'X-API-Key': opts.apiKey },
        body: form,
        signal: abortSignal ? AbortSignal.any([abortSignal, timeout]) : timeout,
      });
    } catch (e) {
      if (timeout.aborted)
        throw new APITimeoutError({ message: 'Plotweaver transcription timed out' });
      throw new APIConnectionError({
        message: `Plotweaver connection failed (${(e as Error).name})`,
      });
    }
    await raiseForStatus(resp, abortSignal);
    const payload = (await resp.json()) as PlotweaverTranscript;
    return {
      type: stt.SpeechEventType.FINAL_TRANSCRIPT,
      requestId: payload.request_id ?? '',
      alternatives: [speechData(payload, opts.language)],
    };
  }

  stream(options?: { connOptions?: APIConnectOptions; language?: string }): SpeechStream {
    const language = options?.language ? normalizeLanguage(options.language) : this.#opts.language;
    if (language && !NIGERIAN_LANGUAGES.has(language)) {
      throw new RangeError(
        `real-time transcription supports ${[...NIGERIAN_LANGUAGES].join(', ')}; use recognize() for '${language}'`,
      );
    }
    const stream = new SpeechStream(
      this,
      { ...this.#opts, language, keyterms: [...this.#opts.keyterms] },
      options?.connOptions,
    );
    this.#streams.add(stream);
    return stream;
  }

  updateOptions(
    opts: Partial<Pick<STTOptions, 'language' | 'endpointMs' | 'domain' | 'format' | 'keyterms'>>,
  ): void {
    this.#opts = {
      ...this.#opts,
      ...opts,
      language: opts.language ? normalizeLanguage(opts.language) : this.#opts.language,
      keyterms: [...(opts.keyterms ?? this.#opts.keyterms)],
    };
    for (const stream of this.#streams) stream.updateOptions(opts);
  }

  /** @internal */
  _forget(stream: SpeechStream): void {
    this.#streams.delete(stream);
  }
}

type Outcome = 'done' | 'reconnect';

export class SpeechStream extends stt.SpeechStream {
  label = 'plotweaver.SpeechStream';
  #stt: STT;
  #opts: ResolvedSTTOptions;
  #logger = log();
  #speaking = false;
  #configurePending: boolean;
  #unfinished: Buffer[] = [];
  #unfinishedBytes = 0;
  #unfinishedAt = 0;
  #replay = false;
  #connectTimeoutMs: number;

  constructor(
    sttInstance: STT,
    opts: ResolvedSTTOptions,
    connOptions: APIConnectOptions = DEFAULT_API_CONNECT_OPTIONS,
  ) {
    super(sttInstance, opts.sampleRate, connOptions);
    this.#stt = sttInstance;
    this.#opts = opts;
    this.#connectTimeoutMs = connOptions.timeoutMs;
    this.#configurePending = opts.keyterms.length > 0 || Boolean(opts.domain);
  }

  updateOptions(opts: LiveOptions): void {
    if (opts.domain !== undefined) this.#opts.domain = opts.domain;
    if (opts.format !== undefined) this.#opts.format = opts.format;
    if (opts.keyterms !== undefined) this.#opts.keyterms = [...opts.keyterms];
    if (opts.domain !== undefined || opts.format !== undefined || opts.keyterms !== undefined) {
      this.#configurePending = true;
    }
  }

  #url(): string {
    const params = new URLSearchParams({
      sample_rate: String(this.#opts.sampleRate),
      encoding: 'pcm_s16le',
      endpoint_ms: String(this.#opts.endpointMs),
      format: this.#opts.format,
    });
    if (this.#opts.domain) params.set('domain', this.#opts.domain);
    if (this.#opts.language) params.set('language', this.#opts.language);
    return `${wsUrl(this.#opts.baseUrl, '/transcriptions/stream')}?${params}`;
  }

  #configureMessage(): string {
    return JSON.stringify({
      event: 'configure',
      format: this.#opts.format,
      ...(this.#opts.keyterms.length ? { keyterms: this.#opts.keyterms } : {}),
      ...(this.#opts.domain ? { domain: this.#opts.domain } : {}),
    });
  }

  #remember(chunk: Buffer): void {
    this.#unfinished.push(chunk);
    this.#unfinishedBytes += chunk.length;
    const limit = this.#opts.sampleRate * 2 * REPLAY_SECONDS;
    while (this.#unfinishedBytes > limit && this.#unfinished.length)
      this.#forget(this.#unfinished[0]!.length);
  }

  #forget(nbytes: number): void {
    let left = Math.min(nbytes, this.#unfinishedBytes);
    this.#unfinishedAt += left;
    this.#unfinishedBytes -= left;
    while (left > 0 && this.#unfinished.length) {
      const head = this.#unfinished[0]!;
      if (head.length <= left) {
        this.#unfinished.shift();
        left -= head.length;
      } else {
        this.#unfinished[0] = head.subarray(left);
        left = 0;
      }
    }
  }

  /** Drop the audio a final covered, keeping what was sent after it for a replay. */
  #forgetUntil(endS: unknown): void {
    if (typeof endS !== 'number') {
      this.#forget(this.#unfinishedBytes);
      return;
    }
    const covered = Math.floor(endS * this.#opts.sampleRate) * 2 - this.#unfinishedAt;
    if (covered > 0) this.#forget(covered);
  }

  protected async run(): Promise<void> {
    try {
      while (!this.closed && (await this.#connection()) === 'reconnect') {
        this.#speaking = false;
      }
    } finally {
      this.#stt._forget(this);
    }
  }

  async #open(): Promise<WebSocket> {
    const ws = new WebSocket(this.#url(), { headers: { 'X-API-Key': this.#opts.apiKey } });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        ws.terminate();
        reject(new APIConnectionError({ message: 'failed to connect to Plotweaver' }));
      }, this.#connectTimeoutMs);
      ws.once('open', () => {
        clearTimeout(timer);
        resolve();
      });
      ws.once('unexpected-response', (_req, res) => {
        clearTimeout(timer);
        const status = res.statusCode ?? 0;
        reject(
          new APIStatusError({
            message: `Plotweaver refused the stream (${status})`,
            options: {
              statusCode: status,
              retryAfter: res.headers['retry-after'] as string | undefined,
            },
          }),
        );
        ws.terminate();
      });
      ws.once('error', (e) => {
        clearTimeout(timer);
        reject(new APIConnectionError({ message: `failed to connect to Plotweaver (${e.name})` }));
      });
    });
    return ws;
  }

  async #connection(): Promise<Outcome> {
    const ws = await this.#open();
    const stop = new AbortController();
    const signal = AbortSignal.any([this.abortSignal, stop.signal]);
    const frameSamples = Math.floor(this.#opts.sampleRate / 20);
    let draining = false;
    let serverEnded = false;
    let lastMessageAt = Date.now();
    this.#configurePending = this.#opts.keyterms.length > 0;

    const outcome = new Promise<Outcome>((resolve, reject) => {
      ws.on('message', (raw: RawData, isBinary: boolean) => {
        if (isBinary) return;
        lastMessageAt = Date.now();
        let event: Record<string, unknown>;
        try {
          event = JSON.parse(raw.toString()) as Record<string, unknown>;
        } catch {
          this.#logger.warn('ignored a malformed Plotweaver message');
          return;
        }
        if (event.event === 'error' || event.event === 'closed') serverEnded = true;
        this.#handle(event).then(
          (result) => result && resolve(result),
          (error: unknown) => reject(error),
        );
      });
      ws.once('close', () => {
        if (serverEnded) return;
        if (draining || this.closed || this.abortSignal.aborted) resolve('done');
        else reject(new APIConnectionError({ message: 'Plotweaver stream closed unexpectedly' }));
      });
      ws.on('error', () => undefined);
    });
    outcome.catch(() => undefined);

    const send = async () => {
      const bytes = new AudioByteStream(this.#opts.sampleRate, 1, frameSamples);
      const sendAudio = (chunk: Buffer) => {
        ws.send(chunk);
        this.#remember(chunk);
      };
      const sendFrames = (frames: ReturnType<AudioByteStream['flush']>) => {
        for (const frame of frames) {
          sendAudio(Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength));
        }
      };

      if (this.#replay) {
        this.#replay = false;
        const pending = Buffer.concat(this.#unfinished);
        this.#unfinished = [];
        this.#unfinishedBytes = 0;
        this.#unfinishedAt = 0;
        const step = frameSamples * 2;
        for (let i = 0; i < pending.length; i += step) sendAudio(pending.subarray(i, i + step));
      }

      while (!signal.aborted) {
        let item;
        try {
          item = await this.input.next({ signal });
        } catch {
          return;
        }
        if (item.done) break;
        if (this.#configurePending) {
          this.#configurePending = false;
          ws.send(this.#configureMessage());
        }
        const data = item.value;
        if (data === SpeechStream.FLUSH_SENTINEL) {
          sendFrames(bytes.flush());
          ws.send(END_MESSAGE);
        } else {
          sendFrames(
            bytes.write(
              data.data.buffer.slice(
                data.data.byteOffset,
                data.data.byteOffset + data.data.byteLength,
              ) as ArrayBuffer,
            ),
          );
        }
      }
      if (signal.aborted) return;
      sendFrames(bytes.flush());
      ws.send(END_MESSAGE);
      draining = true;
      while (
        ws.readyState === WebSocket.OPEN &&
        Date.now() - lastMessageAt < DRAIN_QUIET_MS &&
        !signal.aborted
      ) {
        await sleep(100, signal);
      }
    };

    try {
      const sending = send().catch((e: unknown) => {
        if (!signal.aborted)
          throw new APIConnectionError({
            message: `Plotweaver stream send failed (${(e as Error).name})`,
          });
      });
      const result = await Promise.race([outcome, sending.then(() => 'done' as const)]);
      return result;
    } finally {
      stop.abort();
      ws.removeAllListeners('message');
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
    }
  }

  /** Map one Plotweaver event to LiveKit events; return an outcome when the connection should end. */
  async #handle(event: Record<string, unknown>): Promise<Outcome | undefined> {
    const kind = event.event;
    const offset = this.startTimeOffset;
    if (kind === 'speech_started') {
      if (!this.#speaking) {
        this.#speaking = true;
        this.queue.put({ type: stt.SpeechEventType.START_OF_SPEECH });
      }
    } else if (kind === 'partial') {
      const text = typeof event.text === 'string' ? event.text : '';
      if (text) {
        this.queue.put({
          type: stt.SpeechEventType.INTERIM_TRANSCRIPT,
          requestId: String(event.utterance_id ?? ''),
          alternatives: [speechData(event as PlotweaverTranscript, this.#opts.language, offset)],
        });
      }
    } else if (kind === 'final') {
      if (!this.#speaking) this.queue.put({ type: stt.SpeechEventType.START_OF_SPEECH });
      const data = speechData(event as PlotweaverTranscript, this.#opts.language, offset);
      if (data.text) {
        this.queue.put({
          type: stt.SpeechEventType.FINAL_TRANSCRIPT,
          requestId: String(event.utterance_id ?? ''),
          alternatives: [data],
        });
      }
      this.queue.put({ type: stt.SpeechEventType.END_OF_SPEECH });
      this.#speaking = false;
      this.#forgetUntil(event.end_s);
    } else if (kind === 'closed') {
      const seconds = Number(event.audio_seconds ?? 0);
      if (seconds > 0) {
        this.queue.put({
          type: stt.SpeechEventType.RECOGNITION_USAGE,
          recognitionUsage: { audioDuration: seconds },
        });
      }
      return 'done';
    } else if (kind === 'error') {
      const status = Number(event.status ?? 0);
      const detail = String(event.detail ?? 'stream error');
      if (RECONNECT_STATUS.has(status)) {
        this.#logger.info({ status, detail }, 'Plotweaver stream ended, reconnecting');
        this.#replay = REPLAY_STATUS.has(status);
        if (!this.#replay) this.#forgetUntil(undefined);
        return 'reconnect';
      }
      await sleep(retryAfterMs(event.retry_after_s as number | undefined), this.abortSignal);
      throw new APIStatusError({
        message: `Plotweaver error ${status}: ${detail}`,
        options: { statusCode: status, body: event },
      });
    }
    return undefined;
  }
}
