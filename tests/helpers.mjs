// Test-only helpers. No network beyond loopback, no real tokens/TTS/models.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';

export function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shutiao-public-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

export function makeWav(durationMs = 900, rate = 16000) {
  const samples = Math.max(1, Math.round(rate * durationMs / 1000));
  const dataSize = samples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii'); buf.writeUInt32LE(36 + dataSize, 4); buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii'); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii'); buf.writeUInt32LE(dataSize, 40);
  // Header-only PCM is valid for the WAV-structure checks under test; no audio is played.
  return buf;
}

export async function makeTtsServer(t, { fail = false, durationMs = 900 } = {}) {
  let synthRequests = 0;
  const server = http.createServer(async (req, res) => {
    if (req.url === '/docs') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('ok'); return; }
    if (req.url === '/tts' && req.method === 'POST') {
      synthRequests += 1;
      for await (const _ of req) { /* consume */ }
      if (fail) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'simulated' })); return; }
      const wav = makeWav(durationMs);
      res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': wav.length }); res.end(wav); return;
    }
    res.writeHead(404); res.end();
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  return { port: server.address().port, count: () => synthRequests };
}

export function makeVoiceConfig(dir, port, { voiceLabel = 'test-voice', maxSpeechChars = 300 } = {}) {
  const reference = path.join(dir, 'reference.wav');
  fs.writeFileSync(reference, Buffer.from('test-only reference placeholder'));
  const configFile = path.join(dir, 'voice-tts.config.json');
  fs.writeFileSync(configFile, JSON.stringify({
    schema: 'surfcore.voice-tts.config/1', enabled: true, mode: 'explicit-only', provider: 'gpt-sovits',
    rootDir: dir, pythonRelative: 'runtime/python.exe', apiScript: 'api_v2.py', host: '127.0.0.1', port,
    autoStart: false, startupTimeoutMs: 5000, requestTimeoutMs: 10000, sendTimeoutMs: 10000,
    referenceAudio: reference, referenceText: 'test reference transcript', promptLang: 'zh', textLang: 'zh',
    speedFactor: 1.0, maxSpeechChars, voiceLabel,
  }));
  return configFile;
}

export function makePersona(userDataDir) {
  const file = path.join(userDataDir, 'state', 'persona-core', 'nexus', 'personas', 'current-card.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ label: 'Test Role', text: 'You are a test persona for the shared companion core. Reply with plain text only.' }));
}
