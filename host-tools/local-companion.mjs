// 共享对话核心：QQ 私聊与 SurfPet 是同一份对话的两个壳。
// 这一层拥有唯一的人格提示、共同经历、显式语音回复、长期语音文字账本与串行队列。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { inferPetEmotion } from './local-pet-emotion.mjs';
import { createVoiceService, wantsVoiceReply } from './local-voice.mjs';

const DEFAULT_LOCAL = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const MAX_STORED_MESSAGES = 400;
const MAX_RECENT_IN_PROMPT = 60;
const MAX_VOICE_MEMORY_IN_PROMPT = 30;
const MAX_REPLY_CHARS = 1200;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { return fallback; }
}
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}
function cleanReply(text) {
  return String(text ?? '').trim().replace(/^```(?:text|markdown)?\s*\n?/i, '').replace(/\n?```\s*$/, '').trim();
}
function messageId(prefix) { return `${prefix}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`; }
function localTime(at) {
  const d = new Date(Number(at) || Date.now()), pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
function surfaceLabel(surface) { return surface === 'qq' ? 'QQ' : 'SurfPet桌宠'; }

export function createCompanionCore({
  getBrainControl,
  userDataDir = path.join(DEFAULT_LOCAL, 'SurfCore', 'user-data'),
  operator = null,
  log = () => {},
  audioDir = null,
  voiceOptions = {},
} = {}) {
  const stateDir = path.join(userDataDir, 'companion');
  const conversationFile = path.join(stateDir, 'conversation.json');
  const voiceMemoryFile = path.join(stateDir, 'voice-memory.jsonl');
  const statusFile = path.join(stateDir, 'status.json');
  const personaFile = path.join(userDataDir, 'state', 'persona-core', 'nexus', 'personas', 'current-card.json');
  const audioRoot = path.resolve(audioDir || path.join(userDataDir, 'voice-tts'));
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(audioRoot, { recursive: true });

  function note(level, message) { try { log(level, 'companion: ' + String(message).slice(0, 450)); } catch { } }
  const voice = createVoiceService({
    audioDir: audioRoot, ...voiceOptions,
    log: (level, message) => note(level, 'voice: ' + message),
  });
  function voiceLabel() {
    try { return String(voice.config().voiceLabel || 'configured-voice').slice(0, 120); }
    catch { return 'configured-voice'; }
  }

  let state = readJson(conversationFile, null);
  if (!state || !Array.isArray(state.messages)) state = { schema: 'surfcore.companion.conversation/1', updatedAt: 0, messages: [] };
  let messages = state.messages.filter(m => m && typeof m === 'object' && ['user', 'assistant'].includes(m.role) && typeof m.text === 'string');
  let serial = Promise.resolve();
  let activeChats = 0;
  let lastError = '';

  function saveConversation() {
    state.messages = messages.slice(-MAX_STORED_MESSAGES);
    state.updatedAt = Date.now();
    writeJsonAtomic(conversationFile, state);
  }
  function readVoiceMemories() {
    let text = '';
    try { text = fs.readFileSync(voiceMemoryFile, 'utf8'); } catch { return []; }
    const rows = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try { const row = JSON.parse(line); if (row && typeof row.id === 'string' && typeof row.text === 'string') rows.push(row); } catch { }
    }
    return rows;
  }
  function recordVoiceMemory(message) {
    if (!message || message.role !== 'assistant' || message.modality !== 'voice' || message.delivery?.kind !== 'voice') return false;
    if (!['sent', 'delivered_to_shell'].includes(message.delivery?.status)) return false;
    if (readVoiceMemories().some(v => v.id === message.id)) return false;
    const row = {
      schema: 'surfcore.companion.voice-memory/1', id: message.id, at: message.at, surface: message.surface,
      role: 'assistant', modality: 'voice', text: message.text,
      speech: { provider: 'gpt-sovits', preset: voiceLabel(), durationMs: Number(message.audio?.durationMs || message.delivery?.durationMs || 0) },
      delivery: message.delivery.status, recordedAt: Date.now(),
    };
    try {
      fs.appendFileSync(voiceMemoryFile, JSON.stringify(row) + '\n', { encoding: 'utf8', mode: 0o600 });
      return true;
    } catch (error) { note('warn', 'voice memory append failed: ' + String(error?.message ?? error)); return false; }
  }
  function publicMessage(message) {
    const copy = { ...message };
    if (copy.delivery) copy.delivery = { ...copy.delivery };
    return copy;
  }
  function appendPair(user, assistant) {
    messages.push(user, assistant);
    if (messages.length > MAX_STORED_MESSAGES) messages = messages.slice(-MAX_STORED_MESSAGES);
    saveConversation();
  }
  function appendSingle(message) { messages.push(message); if (messages.length > MAX_STORED_MESSAGES) messages = messages.slice(-MAX_STORED_MESSAGES); saveConversation(); }
  function saveStatus(extra = {}) {
    try {
      const memoryRows = readVoiceMemories();
      writeJsonAtomic(statusFile, {
        schema: 'surfcore.companion.status/1', updatedAt: Date.now(), messages: messages.length,
        busy: activeChats > 0, voiceMemoryRows: memoryRows.length, lastError: lastError || null,
        voiceReplies: memoryRows.length, lastVoiceMemory: memoryRows.at(-1)?.at ?? null,
        voice: voice.status(), ...extra,
      });
    } catch { }
  }

  function visibleForPrompt(message) {
    if (!message || !['user', 'assistant'].includes(message.role)) return false;
    if (message.role !== 'assistant') return true;
    if (message.delivery?.status === 'pending' || message.delivery?.status === 'failed') return false;
    return Boolean(message.text.trim());
  }
  function durationSeconds(ms) { return Math.max(1, Math.round(Number(ms || 0) / 1000)); }
  function deliveryMetadata(message) {
    const surface = surfaceLabel(message.surface);
    if (message.role === 'user') return `来自${surface}的主人消息`;
    if (message.modality === 'voice' && ['sent', 'delivered_to_shell'].includes(message.delivery?.status)) {
      return `你用${surface}语音回复，约${durationSeconds(message.audio?.durationMs)}秒`;
    }
    if (message.delivery?.kind === 'text-fallback') return `你原想用${surface}语音但失败，当时实际发出的是文字`;
    if (message.operator) return `你用${surface}操作模式通道回复`;
    return `你用${surface}文字回复`;
  }
  function voiceMemoryScore(query, text) {
    const q = String(query || '').toLowerCase().replace(/[\s，,。.!！?？、:：；;"'“”‘’（）()]/g, '');
    const t = String(text || '').toLowerCase();
    if (q.length < 2) return 0;
    let score = 0;
    for (let i = 0; i < q.length - 1; i += 1) if (t.includes(q.slice(i, i + 2))) score += 1;
    return score;
  }
  function chooseLongVoiceMemories(currentText, recentIds) {
    const older = readVoiceMemories().filter(v => !recentIds.has(v.id));
    if (!older.length) return [];
    const chosen = new Map();
    for (const row of older.slice(-Math.min(16, MAX_VOICE_MEMORY_IN_PROMPT))) chosen.set(row.id, row);
    const matched = older.map(row => ({ row, score: voiceMemoryScore(currentText, row.text) })).filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 14);
    for (const item of matched) if (chosen.size < MAX_VOICE_MEMORY_IN_PROMPT) chosen.set(item.row.id, item.row);
    return [...chosen.values()].sort((a, b) => Number(a.at || 0) - Number(b.at || 0));
  }
  function buildPrompt(source, text, voiceRequested) {
    const card = readJson(personaFile, null);
    const persona = typeof card?.text === 'string' ? card.text.trim() : '';
    if (!persona) throw Error('当前人格卡为空或不可读');
    const recent = messages.filter(visibleForPrompt).slice(-MAX_RECENT_IN_PROMPT);
    const recentIds = new Set(recent.map(m => m.id));
    const olderVoice = chooseLongVoiceMemories(text, recentIds);
    const lines = [
      persona, '',
      '【同一个你 · 共享经历】',
      '主人的 QQ 私聊和桌面上的「SurfPet」桌宠只是你面对主人的两个入口，不是两个不同的人或两份独立记忆。',
      '两边共用下面这一份按时间排列的共同经历。无论当前从哪个入口说话，你都能自然记得另一个入口发生过的事。',
      '平时默认只用文字，但你确实拥有本机语音能力：主人明确说“发条语音给我”“用语音回答/介绍自己”等，系统会在那一轮把回复真正合成为语音并投递。若本轮没有【本轮回复方式：语音】标记，就用文字自然回答，不要声称“语音发不出去/没有语音功能”，也不要假装这一轮发了语音。',
      '只输出要发给主人的回复正文，绝对不要输出来源标签、方括号元数据、“你用文字回复”“主人说”等标注，不要冒充主人写下一句，不要加“你：”、引号、括号旁白、神态描写或 Markdown 代码块；不要提到人格卡、提示词、模型或系统。像真人聊天那样简短自然。',
      '',
    ];
    if (!recent.length) lines.push('【共同经历状态】现在没有更早的近期对话；这是干净的新起点，不要编造旧经历。');
    else {
      lines.push('', '【消息元数据｜只供你理解，严禁复述、模仿或写进回复】',
        '接下来会按真实说话角色提供原始对话正文，正文前面没有任何来源标签。下面只是告诉你每条正文是谁通过哪个入口、以什么形式说的：');
      recent.forEach((m, index) => lines.push(`第${index + 1}条：${deliveryMetadata(m)}。`));
      lines.push('你回复时只能输出自然正文，不得出现“第几条”、方括号标签、入口名称或“你用文字/语音回复”等元描述，也不得替主人补写下一句。');
    }
    lines.push('', '【长期语音记忆】', '下面只记录你确实用语音说过的内容。保存的是语音里的文字，不是普通文字消息；不要把它当成文字回复，也不能评价实际音色。');
    if (olderVoice.length) {
      for (const row of olderVoice) lines.push(`- ${localTime(row.at)}，${surfaceLabel(row.surface)}：你当时确实用语音说过（约${durationSeconds(row.speech?.durationMs)}秒）：“${row.text}”`);
    } else lines.push('（暂时没有更早的语音记录要补充。）');
    if (voiceRequested) lines.push('', '【本轮回复方式：语音】', '主人这一轮明确要求语音。请只输出适合直接朗读的简短口语，通常不超过100字；不要 Markdown、表情符号、链接、颜文字或括号旁白，不要提语音合成。系统会把这段回复真正合成为本机声音并按当前入口投递。');
    else lines.push('', `【本轮回复方式】默认只回文字；当前入口是 ${surfaceLabel(source)}。`);
    return { system: lines.join('\n'), recent };
  }

  async function synthesizeForReply({ source, originalReply, userText, userMessage, operatorHandled = false }) {
    const synth = await voice.synthesizeReply(originalReply);
    const mood = inferPetEmotion({ userText, replyText: originalReply });
    if (!synth.ok) {
      const notice = `（这次语音没发出来，先用文字回复你。）\n${originalReply}`;
      const ai = {
        id: messageId('a'), role: 'assistant', text: notice, originalText: originalReply, surface: source,
        modality: 'text', at: Date.now(), emotion: mood.emotion, emotionIntensity: mood.intensity,
        ...(operatorHandled ? { operator: true } : {}),
        delivery: { kind: 'text-fallback', status: 'sent', error: String(synth.error || '语音合成失败').slice(0, 180), at: Date.now() },
      };
      appendPair(userMessage, ai);
      lastError = String(synth.error || '语音合成失败').slice(0, 240);
      note('warn', `voice request fell back to text source=${source}: ${lastError}`);
      saveStatus();
      return { ok: true, source, operator: operatorHandled, reply: publicMessage(ai), userMessage: publicMessage(userMessage), voiceRequested: true, voice: { ok: false, error: lastError }, emotion: mood.emotion, emotionIntensity: mood.intensity, latencyMs: Date.now() - (userMessage.at || Date.now()) };
    }
    const durationMs = synth.durationMs;
    const audioFile = path.basename(synth.filePath);
    const ai = {
      id: messageId('a'), role: 'assistant', text: synth.spokenText, originalText: originalReply, surface: source,
      modality: 'voice', at: Date.now(), emotion: mood.emotion, emotionIntensity: mood.intensity,
      ...(operatorHandled ? { operator: true } : {}),
      audio: { id: audioFile, durationMs, sampleRate: synth.sampleRate, bytes: synth.bytes },
      delivery: { kind: 'voice', status: source === 'pet' ? 'delivered_to_shell' : 'pending', durationMs, at: Date.now() },
    };
    appendPair(userMessage, ai);
    if (source === 'pet') recordVoiceMemory(ai);
    lastError = '';
    saveStatus();
    note('info', `voice reply synthesized source=${source} durationMs=${durationMs} spokenChars=${Array.from(synth.spokenText).length}`);
    return {
      ok: true, source, operator: operatorHandled, reply: publicMessage(ai), userMessage: publicMessage(userMessage),
      voiceRequested: true, emotion: mood.emotion, emotionIntensity: mood.intensity, latencyMs: Date.now() - (userMessage.at || Date.now()),
      voice: { ok: true, filePath: synth.filePath, durationMs, sampleRate: synth.sampleRate, bytes: synth.bytes, sendTimeoutMs: synth.sendTimeoutMs, spokenText: synth.spokenText },
    };
  }

  async function finishChat({ source, text, inputModality, voiceRequested, operatorHandled, replyText, startedAt }) {
    const now = Date.now();
    const userMessage = { id: messageId('u'), role: 'user', text, surface: source, modality: inputModality === 'voice' ? 'voice' : 'text', at: now };
    if (voiceRequested) return synthesizeForReply({ source, originalReply: replyText, userText: text, userMessage, operatorHandled });
    const mood = inferPetEmotion({ userText: text, replyText });
    const ai = {
      id: messageId('a'), role: 'assistant', text: replyText, originalText: replyText, surface: source, modality: 'text', at: Date.now(),
      emotion: mood.emotion, emotionIntensity: mood.intensity, ...(operatorHandled ? { operator: true } : {}),
      delivery: { kind: 'text', status: 'sent', at: Date.now() },
    };
    appendPair(userMessage, ai);
    lastError = ''; saveStatus();
    if (operatorHandled) note('info', `operator handled source=${source} replyChars=${Array.from(replyText).length}`);
    else note('info', `chat ok source=${source} userChars=${Array.from(text).length} replyChars=${Array.from(replyText).length} modelMs=${Date.now() - startedAt}`);
    return { ok: true, source, operator: operatorHandled, reply: publicMessage(ai), userMessage: publicMessage(userMessage), voiceRequested: false, voice: null, emotion: mood.emotion, emotionIntensity: mood.intensity, latencyMs: Date.now() - startedAt };
  }

  async function normalChat(source, text, inputModality, voiceRequested) {
    activeChats += 1; saveStatus();
    const startedAt = Date.now();
    try {
      if (typeof getBrainControl !== 'function') throw Error('SurfCore 大脑接口未就绪');
      const built = buildPrompt(source, text, voiceRequested);
      // 角色消息只放原始正文；来源/语音形式等元数据只在 system 中解释，绝不作为仿写模板塞进 assistant 历史。
      const requestMessages = [{ role: 'system', content: built.system }, ...built.recent.map(m => ({ role: m.role, content: m.text }))];
      requestMessages.push({ role: 'user', content: text });
      let result = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const control = getBrainControl();
        if (!control?.model || typeof control.model.complete !== 'function') throw Error('宿主大脑模型调用通道不可用');
        result = await control.model.complete({ messages: requestMessages, tools: [] });
        if (!result?.error) break;
        if (['brain.busy', 'brain.started', 'model.rate-limit'].includes(result.error.code) && attempt < 3) { await sleep(800 * (attempt + 1)); continue; }
        break;
      }
      if (!result || result.error) {
        const code = result?.error?.code || 'unknown';
        lastError = `${code}: ${String(result?.error?.message || '大脑没有返回可用回复')}`.slice(0, 240);
        saveStatus();
        return { ok: false, error: lastError };
      }
      let reply = cleanReply(result.text);
      if (!reply) { lastError = 'model.empty'; saveStatus(); return { ok: false, error: '她这次没有说话（模型返回空）' }; }
      const chars = Array.from(reply); if (chars.length > MAX_REPLY_CHARS) reply = chars.slice(0, MAX_REPLY_CHARS).join('') + '…';
      return await finishChat({ source, text, inputModality, voiceRequested, operatorHandled: false, replyText: reply, startedAt });
    } catch (error) {
      lastError = String(error?.message ?? error).slice(0, 240); note('error', 'chat failed: ' + lastError); saveStatus();
      return { ok: false, error: lastError };
    } finally { activeChats = Math.max(0, activeChats - 1); saveStatus(); }
  }

  async function chat({ source = 'pet', text: rawText = '', inputModality = 'text' } = {}) {
    if (!['qq', 'pet'].includes(source)) return { ok: false, error: '未知对话入口' };
    const text = String(rawText ?? '').trim().slice(0, 8000);
    if (!text) return { ok: false, error: '说点什么吧' };
    const modality = source === 'pet' && inputModality === 'voice' ? 'voice' : 'text';
    const voiceRequested = modality === 'voice' || wantsVoiceReply(text);
    const startedAt = Date.now();
    // /op 口令等确定性控制必须在普通聊天忙时也能立即生效；operator 自己处理并发/忙。
    if (operator && typeof operator.handle === 'function') {
      const op = await operator.handle(text, { source });
      if (op.handled) {
        if (!op.ok) { lastError = String(op.error || '操作模式未完成').slice(0, 240); saveStatus(); return { ok: false, error: lastError }; }
        let opReply = cleanReply(op.replyText);
        if (!opReply) return { ok: false, error: '操作模式没有返回内容' };
        const chars = Array.from(opReply); if (chars.length > MAX_REPLY_CHARS) opReply = chars.slice(0, MAX_REPLY_CHARS).join('') + '…';
        try {
          const out = await finishChat({ source, text, inputModality: modality === 'voice' ? 'voice' : 'text', voiceRequested, operatorHandled: true, replyText: opReply, startedAt });
          if (out.ok) out.toolSteps = op.toolSteps ?? 0;
          return out;
        } catch (error) { lastError = String(error?.message ?? error).slice(0, 240); saveStatus(); return { ok: false, error: lastError }; }
      }
    }
    const run = serial.then(() => normalChat(source, text, modality, voiceRequested), () => normalChat(source, text, modality, voiceRequested));
    serial = run.then(() => undefined, () => undefined);
    return run;
  }

  /** QQ 壳在 SnowLuma 真正确认语音已发送后调用；只有这里会把 QQ 语音写进长期语音账本。 */
  function confirmVoiceDelivery(id, { ok = false, qqMessageId = null, error = '' } = {}) {
    const message = messages.find(m => m.id === String(id) && m.role === 'assistant');
    if (!message || message.delivery?.kind !== 'voice') return { ok: false, error: '找不到待确认的语音回复' };
    if (ok) {
      if (message.delivery.status !== 'sent') {
        message.delivery.status = 'sent'; message.delivery.qqMessageId = qqMessageId === null ? null : String(qqMessageId); message.delivery.at = Date.now();
        saveConversation(); recordVoiceMemory(message); lastError = ''; saveStatus();
        note('info', `voice confirmed sent source=qq messageId=${message.id} qqMessageId=${message.delivery.qqMessageId ?? ''}`);
      }
      return { ok: true, reply: publicMessage(message) };
    }
    const original = String(message.originalText || message.text);
    const failure = `（这次语音没发出来，先用文字回复你。）\n${original}`;
    message.modality = 'text'; message.text = failure;
    message.delivery = { kind: 'text-fallback', status: 'sent', error: String(error || 'QQ 语音发送失败').slice(0, 180), at: Date.now() };
    saveConversation(); lastError = String(error || 'QQ 语音发送失败').slice(0, 240);
    note('warn', `voice QQ delivery failed -> text fallback: ${lastError}`); saveStatus();
    return { ok: true, reply: publicMessage(message), fallbackText: failure };
  }

  function history(limit = 80) {
    const n = Math.max(1, Math.min(MAX_STORED_MESSAGES, Number(limit) || 80));
    return messages.filter(m => visibleForPrompt(m) || (m.role === 'assistant' && m.delivery?.status === 'sent')).slice(-n).map(publicMessage);
  }
  function audioPath(id) {
    const name = path.basename(String(id || ''));
    if (!/^voice-\d+-[a-z0-9]+\.wav$/i.test(name)) return null;
    const file = path.join(audioRoot, name);
    try { return fs.statSync(file).isFile() ? file : null; } catch { return null; }
  }
  function status() {
    const voiceState = voice.status();
    return { ok: true, messages: messages.length, busy: activeChats > 0, lastError: lastError || null, voiceMemoryRows: readVoiceMemories().length, voice: voiceState, files: { conversation: conversationFile, voiceMemory: voiceMemoryFile, status: statusFile }, audioDir: audioRoot };
  }
  saveStatus();
  return { chat, confirmVoiceDelivery, history, audioPath, status, files: { stateDir, conversationFile, voiceMemoryFile, statusFile, audioRoot } };
}
