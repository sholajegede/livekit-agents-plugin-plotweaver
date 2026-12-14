/**
 * Speak a Yoruba sentence with Plotweaver, then transcribe it back.
 *
 * Needs only PLOTWEAVER_API_KEY. Run: npm run smoke
 */
import { initializeLogger } from '@livekit/agents';
import { AudioFrame } from '@livekit/rtc-node';
import 'dotenv/config';
import { writeFile } from 'node:fs/promises';
import * as plotweaver from '../src/index.js';
import { encodeWav } from '../src/wav.js';

const TEXT = 'Ẹ kú àárọ̀. Owó tí ẹ san jẹ́ ẹgbẹ̀rún méjì náírà.';

initializeLogger({ pretty: true, level: 'warn' });

const tts = new plotweaver.TTS({ language: 'yo', voice: 'aderonke' });
const frames: AudioFrame[] = [];
for await (const audio of tts.synthesize(TEXT)) frames.push(audio.frame);

const samples = frames.reduce((n, f) => n + f.data.length, 0);
const pcm = new Int16Array(samples);
let at = 0;
for (const f of frames) {
  pcm.set(f.data, at);
  at += f.data.length;
}
const audio = new AudioFrame(pcm, 24_000, 1, samples);
await writeFile('smoke-test.wav', encodeWav(audio));
console.log(`spoke ${(samples / 24_000).toFixed(1)}s of Yoruba to smoke-test.wav`);

const stt = new plotweaver.STT();
const event = await stt.recognize(frames);
const heard = event.alternatives?.[0];
console.log(`heard (${heard?.language}): ${heard?.text}`);
