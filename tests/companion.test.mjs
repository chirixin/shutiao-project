import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createCompanionCore } from '../host-tools/local-companion.mjs';
import { makeTempDir, makeTtsServer, makeVoiceConfig, makePersona } from './helpers.mjs';

function createTestCore(t, { port, replyFor = text => `回复：${text}` }) {
  const base = makeTempDir(t);
  const userData = path.join(base, 'user-data');
  makePersona(userData);
  const prompts = [];
  const configFile = makeVoiceConfig(base, port);
  const core = createCompanionCore({
    userDataDir: userData,
    audioDir: path.join(base, 'voice-tts'),
    voiceOptions: { configFile },
    log: () => {},
    getBrainControl: () => ({ model: { complete: async request => {
      prompts.push(request);
      const last = request.messages.at(-1)?.content ?? '';
      return { text: replyFor(last) };
    } } }),
  });
  return { core, prompts, base, configFile };
}

function ledgerRows(core) {
  try { return fs.readFileSync(core.files.voiceMemoryFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(JSON.parse); }
  catch { return []; }
}

test('shared history: QQ and optional pet use one prompt/store and role messages stay pure', async t => {
  const tts = await makeTtsServer(t);
  const { core, prompts } = createTestCore(t, { port: tts.port, replyFor: text => text.includes('桌宠') ? '这里是同一个我。' : '普通文字回复。' });

  const first = await core.chat({ source: 'qq', text: '第一条来自QQ。' });
  assert.equal(first.ok, true);
  assert.equal(first.reply.modality, 'text');
  assert.equal(first.voice, null);

  const second = await core.chat({ source: 'pet', text: '桌宠这边还知道刚才的对话吗？' });
  assert.equal(second.ok, true);
  assert.equal(second.reply.surface, 'pet');
  const request = prompts.at(-1).messages;
  assert.deepEqual(request.slice(1, -1).map(m => ({ role: m.role, content: m.content })), [
    { role: 'user', content: '第一条来自QQ。' },
    { role: 'assistant', content: '普通文字回复。' },
  ]);
  assert.match(request[0].content, /消息元数据/);
  assert.match(request[0].content, /第2条：你用QQ文字回复。/);
  for (const m of request.slice(1)) assert.doesNotMatch(m.content, /^\[(?:QQ|SurfPet桌宠)\s*·/);

  const stored = JSON.parse(fs.readFileSync(core.files.conversationFile, 'utf8')).messages;
  assert.deepEqual(stored.map(m => [m.role, m.surface]), [['user', 'qq'], ['assistant', 'qq'], ['user', 'pet'], ['assistant', 'pet']]);
  assert.equal(core.status().voiceMemoryRows, 0);
  assert.equal(tts.count(), 0, 'plain text must never call TTS');
});

test('explicit QQ voice: pending until ack, then tagged long-term memory; older voice still retrieved', async t => {
  const tts = await makeTtsServer(t);
  const { core, prompts } = createTestCore(t, { port: tts.port, replyFor: text => text.includes('轮换消息') ? '收到。' : text.includes('语音') ? '这是第一句语音回复。' : '普通文字回复。' });
  assert.equal((await core.chat({ source: 'qq', text: '普通QQ消息。' })).reply.modality, 'text');
  assert.equal((await core.chat({ source: 'pet', text: '普通桌宠消息。' })).reply.modality, 'text');

  const vr = await core.chat({ source: 'qq', text: '请发一条语音，内容就说：这是第一句语音回复。' });
  assert.equal(vr.ok, true);
  assert.equal(vr.voiceRequested, true);
  assert.equal(vr.reply.modality, 'voice');
  assert.equal(vr.reply.surface, 'qq');
  assert.equal(vr.reply.delivery.status, 'pending');
  assert.equal(vr.voice.ok, true);
  assert.ok(vr.voice.durationMs > 0);
  assert.match(vr.reply.audio.id, /^voice-\d+-\d+\.wav$/);
  assert.equal(tts.count(), 1);
  assert.equal(core.status().voiceMemoryRows, 0, 'pending voice must not enter long-term memory');
  assert.equal(ledgerRows(core).length, 0);

  const ack = core.confirmVoiceDelivery(vr.reply.id, { ok: true, qqMessageId: 'local-mock-message-id' });
  assert.equal(ack.ok, true);
  assert.equal(ack.reply.delivery.status, 'sent');
  const rows = ledgerRows(core);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].modality, 'voice');
  assert.equal(rows[0].surface, 'qq');
  assert.equal(rows[0].text, '这是第一句语音回复。');
  assert.equal(rows[0].speech.provider, 'gpt-sovits');
  assert.equal(rows[0].speech.preset, 'test-voice');
  assert.equal(rows[0].speech.durationMs, 900);
  assert.equal(rows[0].delivery, 'sent');
  assert.equal(core.confirmVoiceDelivery(vr.reply.id, { ok: true }).ok, true, 'duplicate receipt is idempotent');
  assert.equal(ledgerRows(core).length, 1);

  // Push the voice message beyond the 60-message recent prompt window.
  for (let i = 0; i < 31; i += 1) assert.equal((await core.chat({ source: i % 2 ? 'pet' : 'qq', text: `轮换消息 ${i}` })).ok, true);
  prompts.length = 0;
  const recall = await core.chat({ source: 'pet', text: '你之前那句语音回复是什么？' });
  assert.equal(recall.ok, true);
  const req = prompts.at(-1).messages;
  assert.match(req[0].content, /长期语音记忆/);
  assert.match(req[0].content, /你当时确实用语音说过.*这是第一句语音回复/);
  const recentText = req.slice(1, -1).map(m => m.content).join('\n');
  assert.doesNotMatch(recentText, /这是第一句语音回复/, 'voice should be outside the recent window in this regression test');
  assert.doesNotMatch(recentText, /你当时确实用语音说过/);
});

test('optional pet voice mode returns playable audio handle and records surface-tagged memory', async t => {
  const tts = await makeTtsServer(t);
  const { core } = createTestCore(t, { port: tts.port, replyFor: () => '这是桌宠语音。' });
  const r = await core.chat({ source: 'pet', text: '介绍一下你自己。', inputModality: 'voice' });
  assert.equal(r.ok, true);
  assert.equal(r.voiceRequested, true);
  assert.equal(r.reply.modality, 'voice');
  assert.equal(r.reply.surface, 'pet');
  assert.equal(r.reply.delivery.status, 'delivered_to_shell');
  assert.ok(r.reply.audio.id);
  const audio = core.audioPath(r.reply.audio.id);
  assert.ok(audio && fs.existsSync(audio));
  assert.equal(fs.statSync(audio).size, 44 + 16000 * 0.9 * 2, 'valid 16kHz mono16 WAV bytes from test stub');
  const rows = ledgerRows(core);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].surface, 'pet');
  assert.equal(rows[0].delivery, 'delivered_to_shell');
  assert.equal(rows[0].speech.preset, 'test-voice');
});

test('QQ voice send failure downgrades to text fallback and never enters voice memory', async t => {
  const tts = await makeTtsServer(t);
  const { core } = createTestCore(t, { port: tts.port, replyFor: () => '这条不应进入语音长期记忆。' });
  const r = await core.chat({ source: 'qq', text: '发条语音，内容就说：告诉测试。' });
  assert.equal(r.reply.modality, 'voice');
  assert.equal(core.status().voiceMemoryRows, 0);
  const failed = core.confirmVoiceDelivery(r.reply.id, { ok: false, error: 'mock send failed' });
  assert.equal(failed.ok, true);
  assert.equal(failed.reply.modality, 'text');
  assert.equal(failed.reply.delivery.kind, 'text-fallback');
  assert.match(failed.reply.text, /^（这次语音没发出来，先用文字回复你。）/);
  assert.match(failed.reply.text, /这条不应进入语音长期记忆/);
  assert.equal(core.status().voiceMemoryRows, 0);
  assert.equal(fs.existsSync(core.files.voiceMemoryFile), false);
});

test('TTS failure produces text fallback, no pending voice and no memory write', async t => {
  const tts = await makeTtsServer(t, { fail: true });
  const { core } = createTestCore(t, { port: tts.port, replyFor: () => '只能用文字回答了。' });
  const r = await core.chat({ source: 'qq', text: '用语音回答我。' });
  assert.equal(r.ok, true);
  assert.equal(r.voiceRequested, true);
  assert.equal(r.voice.ok, false);
  assert.equal(r.reply.modality, 'text');
  assert.equal(r.reply.delivery.kind, 'text-fallback');
  assert.match(r.reply.text, /这次语音没发出来，先用文字回复你/);
  assert.equal(tts.count(), 1);
  assert.equal(core.status().voiceMemoryRows, 0);
});
