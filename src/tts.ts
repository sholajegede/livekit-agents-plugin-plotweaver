import {
  type APIConnectOptions,
  APIConnectionError,
  APITimeoutError,
  AudioByteStream,
  DEFAULT_API_CONNECT_OPTIONS,
  normalizeLanguage,
  shortuuid,
  tts,
} from '@livekit/agents';
import { AudioFrame, AudioResampler } from '@livekit/rtc-node';
import { DEFAULT_BASE_URL, raiseForStatus, resolveApiKey } from './api.js';
import { NIGERIAN_LANGUAGES, type TTSMode, type TTSModels } from './models.js';
import { decodeWav } from './wav.js';

const SAMPLE_RATE = 24_000;
const NUM_CHANNELS = 1;
const REQUEST_TIMEOUT_MS = 120_000;

export interface TTSOptions {
  /** Language code or name, for example `'yo'`, `'pcm'`, `'sw'` or `'Hausa'`. Default `'yo'`. */
  language: string;
  /** A built-in voice id (`'aderonke'`), its name, or a cloned voice id. Default: the language's default voice. */
  voice?: string;
  /** Pin an engine. Plotweaver picks one when omitted. */
  model?: TTSModels | string;
  /** `'speed'` for the lowest latency, `'quality'` for the most natural voice. Nigerian languages only. */
  mode?: TTSMode;
  /** Read currency, numbers, units and dates as words. Default `true`. */
  normalize: boolean;
  /** Skip quality retries on whole-file languages for lower latency. Default `false`. */
  fast: boolean;
  /** Defaults to the `PLOTWEAVER_API_KEY` environment variable. */
  apiKey?: string;
  baseUrl: string;
}

interface ResolvedTTSOptions extends TTSOptions {
  apiKey: string;
}

const defaults = { language: 'yo', normalize: true, fast: false, baseUrl: DEFAULT_BASE_URL };

export class TTS extends tts.TTS {
  #opts: ResolvedTTSOptions;
  label = 'plotweaver.TTS';

  /**
   * Plotweaver text-to-speech.
   *
   * Yoruba, Hausa, Igbo, Nigerian Pidgin and Nigerian English stream raw audio as it is generated.
   * Other languages are rendered as whole files per sentence.
   */
  constructor(opts: Partial<TTSOptions> = {}) {
    super(SAMPLE_RATE, NUM_CHANNELS, { streaming: false });
    const merged = { ...defaults, ...opts };
    this.#opts = {
      ...merged,
      language: normalizeLanguage(merged.language),
      baseUrl: merged.baseUrl.replace(/\/+$/, ''),
      apiKey: resolveApiKey(opts.apiKey),
    };
  }

  get model(): string {
    return this.#opts.model ?? 'auto';
  }

  get provider(): string {
    return 'Plotweaver';
  }

  updateOptions(opts: Partial<Pick<TTSOptions, 'language' | 'voice' | 'model' | 'mode'>>): void {
    this.#opts = {
      ...this.#opts,
      ...opts,
      language: normalizeLanguage(opts.language ?? this.#opts.language),
    };
  }

  synthesize(
    text: string,
    connOptions: APIConnectOptions = DEFAULT_API_CONNECT_OPTIONS,
    abortSignal?: AbortSignal,
  ): ChunkedStream {
    return new ChunkedStream(this, text, { ...this.#opts }, connOptions, abortSignal);
  }

  stream(): tts.SynthesizeStream {
    throw new Error(
      'Plotweaver TTS takes one request per sentence; AgentSession wraps it in a StreamAdapter for you',
    );
  }
}

export class ChunkedStream extends tts.ChunkedStream {
  label = 'plotweaver.ChunkedStream';
  #opts: ResolvedTTSOptions;

  /** @internal */
  constructor(
    ttsInstance: TTS,
    text: string,
    opts: ResolvedTTSOptions,
    connOptions?: APIConnectOptions,
    abortSignal?: AbortSignal,
  ) {
    super(text, ttsInstance, connOptions, abortSignal);
    this.#opts = opts;
  }

  get #streams(): boolean {
    return NIGERIAN_LANGUAGES.has(this.#opts.language);
  }

  #payload(): Record<string, unknown> {
    const o = this.#opts;
    return {
      text: this.inputText,
      language: o.language,
      normalize: o.normalize,
      ...(o.voice ? { voice_id: o.voice } : {}),
      ...(o.model ? { model: o.model } : {}),
      ...(o.mode && this.#streams ? { mode: o.mode } : {}),
      ...(o.fast && !this.#streams ? { fast: true } : {}),
    };
  }

  protected async run(): Promise<void> {
    const signal = this.abortController.signal;
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let resp: Response;
    try {
      resp = await fetch(`${this.#opts.baseUrl}${this.#streams ? '/speech/stream' : '/speech'}`, {
        method: 'POST',
        headers: { 'X-API-Key': this.#opts.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify(this.#payload()),
        signal: AbortSignal.any([signal, timeout]),
      });
    } catch (e) {
      if (signal.aborted) return;
      if (timeout.aborted) throw new APITimeoutError({ message: 'Plotweaver TTS timed out' });
      throw new APIConnectionError({
        message: `Plotweaver connection failed (${(e as Error).name})`,
      });
    }
    await raiseForStatus(resp, signal);

    const requestId = resp.headers.get('X-Request-ID') ?? shortuuid();
    const frames = new AudioByteStream(SAMPLE_RATE, NUM_CHANNELS);
    let pending: AudioFrame | undefined;
    const emit = (frame: AudioFrame) => {
      if (pending)
        this.queue.put({ requestId, segmentId: requestId, frame: pending, final: false });
      pending = frame;
    };

    try {
      if (this.#streams) {
        for await (const chunk of resp.body ?? []) {
          for (const frame of frames.write(toArrayBuffer(chunk))) emit(frame);
        }
      } else {
        const wav = decodeWav(Buffer.from(await resp.arrayBuffer()));
        for (const frame of frames.write(
          toArrayBuffer(resampled(wav.pcm, wav.sampleRate, wav.channels)),
        )) {
          emit(frame);
        }
      }
      for (const frame of frames.flush()) emit(frame);
    } catch (e) {
      if (signal.aborted) return;
      throw new APIConnectionError({
        message: `Plotweaver audio stream failed (${(e as Error).name})`,
      });
    }
    if (pending) this.queue.put({ requestId, segmentId: requestId, frame: pending, final: true });
    this.queue.close();
  }
}

function toArrayBuffer(view: Uint8Array | Int16Array): ArrayBuffer {
  return view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength) as ArrayBuffer;
}

function resampled(pcm: Int16Array, sampleRate: number, channels: number): Int16Array {
  if (sampleRate === SAMPLE_RATE && channels === NUM_CHANNELS) return pcm;
  const mono =
    channels === 1
      ? pcm
      : Int16Array.from({ length: pcm.length / channels }, (_, i) => pcm[i * channels] ?? 0);
  if (sampleRate === SAMPLE_RATE) return mono;
  const resampler = new AudioResampler(sampleRate, SAMPLE_RATE, NUM_CHANNELS);
  const out = [
    ...resampler.push(new AudioFrame(mono, sampleRate, 1, mono.length)),
    ...resampler.flush(),
  ];
  const total = out.reduce((n, f) => n + f.data.length, 0);
  const merged = new Int16Array(total);
  let at = 0;
  for (const f of out) {
    merged.set(f.data, at);
    at += f.data.length;
  }
  return merged;
}
