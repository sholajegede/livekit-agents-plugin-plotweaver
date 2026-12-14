# livekit-agents-plugin-plotweaver

[![npm](https://img.shields.io/npm/v/livekit-agents-plugin-plotweaver)](https://www.npmjs.com/package/livekit-agents-plugin-plotweaver)
[![Node](https://img.shields.io/node/v/livekit-agents-plugin-plotweaver)](https://www.npmjs.com/package/livekit-agents-plugin-plotweaver)
[![CI](https://github.com/sholajegede/livekit-agents-plugin-plotweaver/actions/workflows/ci.yml/badge.svg)](https://github.com/sholajegede/livekit-agents-plugin-plotweaver/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](https://github.com/sholajegede/livekit-agents-plugin-plotweaver/blob/main/LICENSE)

[Plotweaver](https://www.plotweaver.app) speech-to-text and text-to-speech for [LiveKit Agents for Node.js](https://docs.livekit.io/agents/).

With it, a LiveKit voice agent written in TypeScript can hear and speak Yoruba, Hausa, Igbo, Nigerian Pidgin and Nigerian English, including speech that switches between them mid-sentence, and speak 86 languages in total. It runs on Plotweaver's STORM models: STORM ASR 2.0 for listening and STORM v1.5 / Gust for speaking.

Most speech models treat African languages and code-switching as edge cases. A caller in Lagos who says "Ẹ kú àárọ̀, I want to check my balance" gets a broken transcript, and the agent answers with an English voice reading Yoruba badly. Plotweaver is built for that caller. This plugin puts it behind LiveKit's standard `STT` and `TTS` interfaces, so you switch to it by changing two lines. A Python version is published as [`livekit-plugins-plotweaver`](https://pypi.org/project/livekit-plugins-plotweaver/).

> Community plugin. Not maintained by LiveKit or Plotweaver.

## How it fits

![How the plugin fits into a LiveKit Node.js agent: the caller's audio goes through the LiveKit room to plotweaver.STT, which streams it to Plotweaver's real-time transcription; the LLM's reply goes sentence by sentence to plotweaver.TTS, which streams Plotweaver's speech back to the caller.](https://raw.githubusercontent.com/sholajegede/livekit-agents-plugin-plotweaver/main/docs/architecture.png)

- **STT** streams the caller's audio to Plotweaver's real-time endpoint in 50 ms frames. Plotweaver decides when a sentence ends (a pause of `endpointMs`), sends interim text about every 0.4 s, then the final sentence with the language it heard. If the caller mixes Yoruba and English, `sourceLanguages` lists both.
- **TTS** sends each sentence of the reply as its own request. In the five Nigerian languages the audio streams back as it is generated, with the first audio in about a tenth of a second on STORM Gust. Other African languages come back as one file per sentence. Sending one sentence per request is what Plotweaver recommends for live calls: an interruption then costs only that sentence.

## Install

```bash
npm install livekit-agents-plugin-plotweaver
```

Needs Node.js 22 or later, `@livekit/agents` 1.12 or later and `@livekit/rtc-node`, which your agent already has.

Create an API key in the [Plotweaver app](https://app.plotweaver.app) under API keys and set it:

```bash
export PLOTWEAVER_API_KEY=pw_live_...
```

## Use it in an agent

```ts
import { voice } from '@livekit/agents';
import * as openai from '@livekit/agents-plugin-openai';
import * as silero from '@livekit/agents-plugin-silero';
import * as plotweaver from 'livekit-agents-plugin-plotweaver';

const session = new voice.AgentSession({
  vad: await silero.VAD.load(),
  stt: new plotweaver.STT(),
  llm: new openai.LLM({ model: 'gpt-4.1-mini' }),
  tts: new plotweaver.TTS({ language: 'yo', voice: 'aderonke' }),
  turnHandling: { turnDetection: 'stt' },
});
```

`turnDetection: 'stt'` lets Plotweaver's own end-of-sentence detection decide when the caller has finished.

Tell the LLM to write Yoruba with full tone marks and dotted letters, Igbo with its dotted letters and Hausa with its hooked letters (ɓ, ɗ, ƙ). The voice reads exactly what it is given.

A complete agent is in [`examples/agent.ts`](https://github.com/sholajegede/livekit-agents-plugin-plotweaver/blob/main/examples/agent.ts). [`examples/smoke-test.ts`](https://github.com/sholajegede/livekit-agents-plugin-plotweaver/blob/main/examples/smoke-test.ts) checks your key without LiveKit: it speaks a Yoruba sentence to a WAV file and transcribes it back.

## STT options

| Option       | Default   | What it does                                                                                                                                                                                                              |
| ------------ | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `language`   | detected  | Optional. Plotweaver detects yo, ha, ig, pcm and en itself. Required only for the beta languages in `recognize()`.                                                                                                        |
| `sampleRate` | `16000`   | Sample rate of the audio sent, 8000 to 48000.                                                                                                                                                                             |
| `endpointMs` | `700`     | Pause that ends a sentence, 200 to 5000 ms. Lower answers faster; higher lets slow speakers pause.                                                                                                                        |
| `domain`     | none      | `'medical'` adds drug names, Nigerian brands, lab tests and prescription short forms.                                                                                                                                     |
| `format`     | `'smart'` | `'smart'` writes numbers, money, dates and phone numbers as digits (`₦20,000`, `250 mg`). `'verbatim'` writes them as said.                                                                                               |
| `keyterms`   | none      | Words the audio may contain: product, brand, place or medicine names. Add how a term is said with `'Lonart\|lo nat'` or `{ term: 'Lonart', sounds_like: ['lo nat'] }`. Sent as a `configure` event when the stream opens. |

`updateOptions({ keyterms, domain, format })` changes these on open streams; they apply to the sentences that follow.

Batch transcription (`stt.recognize(frames)`) also works, and covers 20 more African languages in beta, including Swahili, Zulu, Amharic, Kinyarwanda and Wolof (pass `language`). Those languages work on recordings only, so `stt.stream()` throws a `RangeError` if you set one of them.

## TTS options

| Option      | Default              | What it does                                                                                                                                               |
| ----------- | -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `language`  | `'yo'`               | Code or name: `'yo'`, `'ha'`, `'ig'`, `'pcm'`, `'en'`, `'sw'`, `'Hausa'`…                                                                                  |
| `voice`     | language default     | A voice id (`'aderonke'`), its name (`'Adérónkẹ́'`) or a cloned voice id. Every built-in Nigerian voice speaks all five Nigerian languages.                 |
| `model`     | auto                 | Pin `'storm-v1'`, `'storm-gust'`, `'storm-v3'` or `'storm-ensemble'`. See Plotweaver's [model list](https://app.plotweaver.app/docs#services-at-a-glance). |
| `mode`      | Plotweaver's default | `'speed'` for the lowest latency, `'quality'` for the most natural voice. Nigerian languages only.                                                         |
| `normalize` | `true`               | Reads currency, numbers, units and dates as words (`₦5.75 million` becomes "five point seven five million naira").                                         |
| `fast`      | `false`              | Skip quality retries on whole-file languages for lower latency.                                                                                            |

Default voices: `aderonke` (Yoruba), `maryam` (Hausa), `chinwe` (Igbo), `ufuoma` (Pidgin), `bisola` (Nigerian English). The full list is at `GET https://api.plotweaver.app/v1/voices`.

## What to know before production

- **Keys stay on the server.** The agent runs server-side, so this is already the case with LiveKit.
- **Limits.** One account holds up to 8 real-time transcription connections and 12 speech streams at once. Requests per minute depend on your plan. Over a limit, Plotweaver answers 429 with `Retry-After` (or `retry_after_s` on a stream); the plugin waits that long, up to 30 seconds, and then LiveKit retries.
- **Billing.** Transcription is billed per second of audio sent. Streaming speech bills the whole sentence once audio has started, even if the caller interrupts.
- **Long sessions.** A transcription stream carries up to 30 minutes of audio and closes after 30 seconds with no audio. The plugin reconnects on both, and on dropped connections. When Plotweaver's side drops (502 or 504), it resends the audio after the last finished sentence, as Plotweaver's docs ask, so the caller's half-finished sentence is not lost.
- **Real-time languages.** Streaming in both directions covers the five Nigerian languages. Other languages work for speech as whole files and for batch transcription.

## Development

```bash
npm install
npm test
npm run lint
npm run typecheck
npm run build
```

The tests run against a local fake of the Plotweaver API, so they need no key. CI runs the same checks on Node.js 22 and 24. Changes are listed in [CHANGELOG.md](https://github.com/sholajegede/livekit-agents-plugin-plotweaver/blob/main/CHANGELOG.md).

## License

Apache-2.0
