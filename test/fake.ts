import { type IncomingMessage, type ServerResponse, createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer } from 'ws';

export interface ScriptStep {
  afterAudio?: number;
  send: Record<string, unknown>[];
}

export function pcmTone(seconds: number, sampleRate = 24_000): Buffer {
  const samples = Math.floor(seconds * sampleRate);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) buf.writeInt16LE(16, i * 2);
  return buf;
}

export function wavBytes(seconds: number, sampleRate = 24_000): Buffer {
  const data = pcmTone(seconds, sampleRate);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

export interface RecordedRequest {
  path: string;
  key: string | undefined;
  json?: Record<string, unknown>;
  form?: Record<string, string>;
}

/** A local stand-in for the parts of the Plotweaver API the plugin calls. */
export class FakePlotweaver {
  requests: RecordedRequest[] = [];
  wsMessages: (Record<string, unknown> | number)[] = [];
  wsQuery: Record<string, string> = {};
  wsScript: ScriptStep[] = [];
  wsConnections = 0;
  wsAudio: number[] = [];
  ttsStatus = 200;
  sttStatus = 200;
  retryAfter: string | undefined;
  wavSampleRate = 24_000;
  baseUrl = '';
  #server = createServer((req, res) => void this.#route(req, res));
  #wss = new WebSocketServer({ noServer: true });

  async start(): Promise<this> {
    this.#server.on('upgrade', (req, socket, head) => {
      this.#wss.handleUpgrade(req, socket, head, (ws) => this.#stream(req, ws));
    });
    await new Promise<void>((resolve) => this.#server.listen(0, '127.0.0.1', resolve));
    const { port } = this.#server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${port}/v1`;
    return this;
  }

  async stop(): Promise<void> {
    for (const client of this.#wss.clients) client.terminate();
    this.#server.closeAllConnections();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
  }

  #error(res: ServerResponse, status: number): void {
    const detail =
      status === 429 ? { code: 'rate_limit_exceeded', message: 'slow down' } : 'bad key';
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      'X-Request-ID': 'req-err',
    };
    if (this.retryAfter !== undefined) headers['Retry-After'] = this.retryAfter;
    res.writeHead(status, headers).end(JSON.stringify({ detail }));
  }

  async #route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks);
    const path = (req.url ?? '').split('?')[0] ?? '';
    const key = req.headers['x-api-key'] as string | undefined;

    if (path === '/v1/speech/stream' || path === '/v1/speech') {
      this.requests.push({
        path,
        key,
        json: JSON.parse(body.toString()) as Record<string, unknown>,
      });
      if (this.ttsStatus !== 200) return this.#error(res, this.ttsStatus);
      if (path === '/v1/speech') {
        res.writeHead(200, { 'Content-Type': 'audio/wav', 'X-Request-ID': 'req-file' });
        return void res.end(wavBytes(0.5, this.wavSampleRate));
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'X-Request-ID': 'req-stream',
      });
      for (let i = 0; i < 5; i++) res.write(pcmTone(0.1));
      return void res.end();
    }

    if (path === '/v1/transcriptions') {
      const form = await new Response(body, {
        headers: { 'content-type': req.headers['content-type'] ?? '' },
      }).formData();
      const fields: Record<string, string> = {};
      for (const [name, value] of form.entries())
        fields[name] = typeof value === 'string' ? value : '<file>';
      this.requests.push({ path, key, form: fields });
      if (this.sttStatus !== 200) return this.#error(res, this.sttStatus);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return void res.end(
        JSON.stringify({
          request_id: 'req-asr',
          language: null,
          detected_language: 'yo',
          languages_detected: ['yo', 'en'],
          text: 'Ẹ kú àárọ̀ everyone',
          audio_duration_s: 1.0,
          model: 'storm-asr-2.0',
        }),
      );
    }
    res.writeHead(404).end();
  }

  #stream(req: IncomingMessage, ws: import('ws').WebSocket): void {
    this.wsConnections += 1;
    const url = new URL(req.url ?? '', 'http://localhost');
    this.wsQuery = Object.fromEntries(url.searchParams);
    this.requests.push({ path: url.pathname, key: req.headers['x-api-key'] as string | undefined });
    const script = this.wsScript;
    let audioBytes = 0;
    this.wsAudio.push(0);
    const index = this.wsAudio.length - 1;
    const sendAll = (events: Record<string, unknown>[]) => {
      for (const event of events) {
        ws.send(JSON.stringify(event));
        if (event.event === 'error' || event.event === 'closed') {
          ws.close();
          return true;
        }
      }
      return false;
    };

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        audioBytes += (data as Buffer).length;
        this.wsAudio[index] = audioBytes;
        this.wsMessages.push((data as Buffer).length);
        const next = script[0];
        if (next?.afterAudio && audioBytes >= next.afterAudio) {
          script.shift();
          sendAll(next.send);
        }
        return;
      }
      const message = JSON.parse(data.toString()) as Record<string, unknown>;
      this.wsMessages.push(message);
      if (message.event === 'end' && audioBytes > 0) {
        const next = script[0] && !script[0].afterAudio ? script.shift() : undefined;
        if (next && sendAll(next.send)) return;
        const rate = Number(this.wsQuery.sample_rate ?? 16_000);
        ws.send(
          JSON.stringify({
            event: 'closed',
            reason: 'done',
            audio_seconds: Math.round((audioBytes / 2 / rate) * 100) / 100,
          }),
        );
        ws.close();
      }
    });
  }
}
