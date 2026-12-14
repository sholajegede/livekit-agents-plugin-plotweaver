import { APIStatusError, initializeLogger, type tts } from '@livekit/agents';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { TTS, type TTSOptions } from '../src/index.js';
import { FakePlotweaver } from './fake.js';

beforeAll(() => initializeLogger({ pretty: false, level: 'silent' }));

let fake: FakePlotweaver;
beforeEach(async () => {
  fake = await new FakePlotweaver().start();
});
afterEach(async () => {
  await fake.stop();
});

const noRetry = { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 5000 };

function makeTts(opts: Partial<TTSOptions> = {}) {
  return new TTS({ apiKey: 'pw_test', baseUrl: fake.baseUrl, ...opts });
}

async function collect(stream: AsyncIterable<tts.SynthesizedAudio>) {
  const frames: tts.SynthesizedAudio[] = [];
  for await (const audio of stream) frames.push(audio);
  return frames;
}

const seconds = (frames: tts.SynthesizedAudio[]) =>
  frames.reduce((total, f) => total + f.frame.samplesPerChannel / f.frame.sampleRate, 0);

describe('TTS', () => {
  it('streams raw PCM for Nigerian languages', async () => {
    const frames = await collect(
      makeTts({ language: 'yo', voice: 'aderonke', mode: 'speed' }).synthesize('Ẹ kú àárọ̀'),
    );
    const request = fake.requests[0]!;
    expect(request.path).toBe('/v1/speech/stream');
    expect(request.key).toBe('pw_test');
    expect(request.json).toEqual({
      text: 'Ẹ kú àárọ̀',
      language: 'yo',
      normalize: true,
      voice_id: 'aderonke',
      mode: 'speed',
    });
    expect(seconds(frames)).toBeCloseTo(0.5, 2);
    expect(frames.every((f) => f.frame.sampleRate === 24_000)).toBe(true);
    expect(frames.at(-1)?.final).toBe(true);
    expect(frames.slice(0, -1).every((f) => !f.final)).toBe(true);
  });

  it('accepts language names', async () => {
    await collect(makeTts({ language: 'Hausa' }).synthesize('Sannu'));
    expect(fake.requests[0]?.json?.language).toBe('ha');
    expect(fake.requests[0]?.path).toBe('/v1/speech/stream');
  });

  it('uses whole files for other languages and resamples them to 24 kHz', async () => {
    fake.wavSampleRate = 22_050;
    const frames = await collect(
      makeTts({ language: 'sw', fast: true, mode: 'speed' }).synthesize('Habari yako'),
    );
    const request = fake.requests[0]!;
    expect(request.path).toBe('/v1/speech');
    expect(request.json?.fast).toBe(true);
    expect(request.json).not.toHaveProperty('mode');
    expect(frames.every((f) => f.frame.sampleRate === 24_000)).toBe(true);
    expect(seconds(frames)).toBeCloseTo(0.5, 1);
  });

  it('applies updateOptions to the next request', async () => {
    const instance = makeTts({ language: 'yo' });
    instance.updateOptions({ language: 'pcm', voice: 'ovie' });
    await collect(instance.synthesize('How far'));
    expect(fake.requests[0]?.json).toMatchObject({ language: 'pcm', voice_id: 'ovie' });
  });

  it('does not retry an auth error', async () => {
    fake.ttsStatus = 401;
    const instance = makeTts();
    const errors: unknown[] = [];
    instance.on('error', (e) => errors.push(e.error));
    await collect(instance.synthesize('Bawo ni', noRetry)).catch(() => undefined);
    expect(fake.requests).toHaveLength(1);
    expect(errors[0]).toBeInstanceOf(APIStatusError);
    expect((errors[0] as APIStatusError).retryable).toBe(false);
  });

  it('marks rate limits retryable, names the code and waits for Retry-After', async () => {
    fake.ttsStatus = 429;
    fake.retryAfter = '0.2';
    const instance = makeTts();
    const errors: unknown[] = [];
    instance.on('error', (e) => errors.push(e.error));
    const started = Date.now();
    await collect(instance.synthesize('Bawo ni', noRetry)).catch(() => undefined);
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    const error = errors[0] as APIStatusError;
    expect(error.statusCode).toBe(429);
    expect(error.retryable).toBe(true);
    expect(error.message).toContain('rate_limit_exceeded');
  });

  it('requires an API key', () => {
    const saved = process.env.PLOTWEAVER_API_KEY;
    delete process.env.PLOTWEAVER_API_KEY;
    try {
      expect(() => new TTS()).toThrow(/PLOTWEAVER_API_KEY/);
    } finally {
      if (saved !== undefined) process.env.PLOTWEAVER_API_KEY = saved;
    }
  });
});
