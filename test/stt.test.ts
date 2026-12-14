import { APIStatusError, initializeLogger, stt } from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { STT, type STTOptions } from '../src/index.js';
import { FakePlotweaver } from './fake.js';

const SR = 16_000;
const FRAME_BYTES = (SR / 20) * 2;

beforeAll(() => initializeLogger({ pretty: false, level: 'silent' }));

let fake: FakePlotweaver;
beforeEach(async () => {
  fake = await new FakePlotweaver().start();
});
afterEach(async () => {
  await fake.stop();
});

function frame(seconds: number): AudioFrame {
  const samples = Math.floor(seconds * SR);
  return new AudioFrame(new Int16Array(samples), SR, 1, samples);
}

function makeStt(opts: Partial<STTOptions> = {}) {
  return new STT({ apiKey: 'pw_test', baseUrl: fake.baseUrl, ...opts });
}

async function drain(stream: AsyncIterable<stt.SpeechEvent>): Promise<stt.SpeechEvent[]> {
  const events: stt.SpeechEvent[] = [];
  for await (const event of stream) events.push(event);
  return events;
}

async function runStream(stream: ReturnType<STT['stream']>, seconds = 1) {
  stream.pushFrame(frame(seconds));
  stream.endInput();
  return drain(stream);
}

describe('STT streaming', () => {
  it('emits partial, final and the languages heard', async () => {
    fake.wsScript = [
      {
        afterAudio: 3200,
        send: [
          { event: 'speech_started', utterance_id: 1, start_s: 0.1 },
          { event: 'partial', text: 'Ẹ kú', utterance_id: 1 },
        ],
      },
      {
        send: [
          {
            event: 'final',
            text: 'Ẹ kú àárọ̀ everyone',
            utterance_id: 1,
            start_s: 0.1,
            end_s: 0.9,
            language: 'yo',
            languages: ['yo', 'en'],
          },
        ],
      },
    ];
    const events = await runStream(makeStt({ endpointMs: 500, domain: 'medical' }).stream());
    expect(events.slice(0, 4).map((e) => e.type)).toEqual([
      stt.SpeechEventType.START_OF_SPEECH,
      stt.SpeechEventType.INTERIM_TRANSCRIPT,
      stt.SpeechEventType.FINAL_TRANSCRIPT,
      stt.SpeechEventType.END_OF_SPEECH,
    ]);
    const final = events[2]!.alternatives![0];
    expect(final.text).toBe('Ẹ kú àárọ̀ everyone');
    expect(final.language).toBe('yo');
    expect(final.sourceLanguages).toEqual(['yo', 'en']);
    const usage = events.find((e) => e.type === stt.SpeechEventType.RECOGNITION_USAGE);
    expect(usage?.recognitionUsage?.audioDuration).toBeCloseTo(1, 1);
    expect(fake.wsQuery).toMatchObject({
      sample_rate: '16000',
      encoding: 'pcm_s16le',
      endpoint_ms: '500',
      domain: 'medical',
    });
    expect(fake.requests[0]?.key).toBe('pw_test');
  });

  it('sends audio in 50 ms frames', async () => {
    await runStream(makeStt().stream(), 0.5);
    const sizes = fake.wsMessages.filter((m): m is number => typeof m === 'number');
    expect(sizes.length).toBeGreaterThan(0);
    expect(sizes.every((n) => n === FRAME_BYTES)).toBe(true);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(0.5 * SR * 2);
  });

  it('sends keyterms, including pronunciation hints, as a configure event', async () => {
    const hint = { term: 'Lonart', sounds_like: ['lo nat'] };
    await runStream(makeStt({ keyterms: ['Coartem|ko atem', hint] }).stream());
    const configure = fake.wsMessages.find(
      (m): m is Record<string, unknown> => typeof m === 'object' && m.event === 'configure',
    );
    expect(configure).toMatchObject({ keyterms: ['Coartem|ko atem', hint], format: 'smart' });
  });

  it('reconnects when Plotweaver ends an idle stream', async () => {
    fake.wsScript = [{ afterAudio: 3200, send: [{ event: 'error', status: 408, detail: 'idle' }] }];
    const stream = makeStt().stream();
    stream.pushFrame(frame(0.5));
    await new Promise((r) => setTimeout(r, 400));
    stream.pushFrame(frame(0.5));
    stream.endInput();
    await drain(stream);
    expect(fake.wsConnections).toBe(2);
  });

  it('resends the audio after the last final when the connection drops', async () => {
    fake.wsScript = [
      {
        afterAudio: FRAME_BYTES * 4,
        send: [{ event: 'final', text: 'Bawo ni', utterance_id: 1, end_s: 0.2 }],
      },
      { afterAudio: FRAME_BYTES * 6, send: [{ event: 'error', status: 502, detail: 'dropped' }] },
    ];
    const stream = makeStt().stream();
    stream.pushFrame(frame(0.3));
    await new Promise((r) => setTimeout(r, 400));
    stream.endInput();
    await drain(stream);
    expect(fake.wsConnections).toBe(2);
    expect(fake.wsAudio[0]).toBe(FRAME_BYTES * 6);
    expect(fake.wsAudio[1]).toBe(FRAME_BYTES * 2);
  });

  it('waits for retry_after_s before retrying when Plotweaver is busy', async () => {
    fake.wsScript = [
      {
        afterAudio: 3200,
        send: [{ event: 'error', status: 429, retry_after_s: 0.2, detail: 'busy' }],
      },
    ];
    const stream = makeStt().stream({
      connOptions: { maxRetry: 1, retryIntervalMs: 0, timeoutMs: 5000 },
    });
    const started = Date.now();
    stream.pushFrame(frame(0.5));
    while (fake.wsConnections < 2) {
      expect(Date.now() - started).toBeLessThan(5000);
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(Date.now() - started).toBeGreaterThanOrEqual(200);
    stream.pushFrame(frame(0.2));
    stream.endInput();
    await drain(stream);
    expect(fake.wsConnections).toBe(2);
  });

  it('surfaces an auth error without retrying', async () => {
    fake.wsScript = [
      { afterAudio: 3200, send: [{ event: 'error', status: 401, detail: 'bad key' }] },
    ];
    const sttInstance = makeStt();
    const errors: unknown[] = [];
    sttInstance.on('error', (e) => errors.push(e.error));
    const stream = sttInstance.stream({
      connOptions: { maxRetry: 0, retryIntervalMs: 0, timeoutMs: 5000 },
    });
    stream.pushFrame(frame(1));
    stream.endInput();
    await drain(stream).catch(() => undefined);
    expect(fake.wsConnections).toBe(1);
    expect(errors[0]).toBeInstanceOf(APIStatusError);
    expect((errors[0] as APIStatusError).statusCode).toBe(401);
  });

  it('rejects real-time streaming for recordings-only languages', () => {
    expect(() => makeStt({ language: 'sw' }).stream()).toThrow(/recognize/);
  });
});

describe('STT recognize', () => {
  it('posts a WAV file and reports the languages heard', async () => {
    const event = await makeStt({ keyterms: ['Coartem'] }).recognize([frame(1)]);
    const request = fake.requests[0]!;
    expect(request.path).toBe('/v1/transcriptions');
    expect(request.form).toMatchObject({
      file: '<file>',
      format: 'smart',
      keyterms: '["Coartem"]',
    });
    const data = event.alternatives![0];
    expect(data.text).toBe('Ẹ kú àárọ̀ everyone');
    expect(data.language).toBe('yo');
    expect(data.sourceLanguages).toEqual(['yo', 'en']);
  });
});

describe('STT options', () => {
  it('validates sample rate and endpoint', () => {
    expect(() => new STT({ apiKey: 'k', sampleRate: 4000 })).toThrow(RangeError);
    expect(() => new STT({ apiKey: 'k', endpointMs: 100 })).toThrow(RangeError);
  });
});
