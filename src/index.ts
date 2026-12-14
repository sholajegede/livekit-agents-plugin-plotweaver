import { Plugin } from '@livekit/agents';
import { VERSION } from './version.js';

export * from './models.js';
export { STT, SpeechStream, type STTOptions } from './stt.js';
export { TTS, ChunkedStream, type TTSOptions } from './tts.js';
export { VERSION } from './version.js';

class PlotweaverPlugin extends Plugin {
  constructor() {
    super({ title: 'plotweaver', version: VERSION, package: 'livekit-agents-plugin-plotweaver' });
  }
}

Plugin.registerPlugin(new PlotweaverPlugin());
