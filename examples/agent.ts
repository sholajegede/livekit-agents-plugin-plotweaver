/**
 * A Yoruba bank-support voice agent: Plotweaver hears and speaks, OpenAI writes the replies.
 *
 * Needs PLOTWEAVER_API_KEY, OPENAI_API_KEY and LiveKit credentials (LIVEKIT_URL,
 * LIVEKIT_API_KEY, LIVEKIT_API_SECRET). Run: npm run agent
 */
import {
  type JobContext,
  type JobProcess,
  ServerOptions,
  cli,
  defineAgent,
  voice,
} from '@livekit/agents';
import * as openai from '@livekit/agents-plugin-openai';
import * as silero from '@livekit/agents-plugin-silero';
import 'dotenv/config';
import { fileURLToPath } from 'node:url';
import * as plotweaver from '../src/index.js';

const LANGUAGE = process.env.AGENT_LANGUAGE ?? 'yo';
const VOICE = process.env.AGENT_VOICE ?? 'aderonke';

const INSTRUCTIONS = `You answer customer calls for a Nigerian bank. Reply in the language the caller
uses, and switch when they switch. Keep replies to one or two short sentences. Write Yoruba with
full tone marks and dotted letters, Igbo with its dotted letters and Hausa with its hooked letters
(ɓ, ɗ, ƙ), because the voice reads exactly what you write. Never ask for a PIN, password or full
card number.`;

export default defineAgent({
  prewarm: async (proc: JobProcess) => {
    proc.userData.vad = await silero.VAD.load();
  },
  entry: async (ctx: JobContext) => {
    const session = new voice.AgentSession({
      vad: ctx.proc.userData.vad as silero.VAD,
      stt: new plotweaver.STT({ endpointMs: 600 }),
      llm: new openai.LLM({ model: process.env.LLM_MODEL ?? 'gpt-4.1-mini' }),
      tts: new plotweaver.TTS({ language: LANGUAGE, voice: VOICE, mode: 'speed' }),
      turnHandling: { turnDetection: 'stt' },
    });
    await session.start({ agent: new voice.Agent({ instructions: INSTRUCTIONS }), room: ctx.room });
    await ctx.connect();
    session.generateReply({ instructions: 'Greet the caller in Yoruba and ask how you can help.' });
  },
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  cli.runApp(new ServerOptions({ agent: fileURLToPath(import.meta.url) }));
}
