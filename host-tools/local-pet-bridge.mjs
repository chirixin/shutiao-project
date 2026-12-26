// 本地SurfPet SurfPet ↔ SurfCore 0.8.11 兼容桥。
// 旧桌宠使用 /dsh-surfcore/pet-api 的本地令牌协议；新版核心没有这个接口。
// 这里只实现桌宠需要的协议，并把文字对话交给新版宿主大脑当前选中的模型。
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { inferPetEmotion } from './local-pet-emotion.mjs';
import { createLocalOperator } from './local-operator.mjs';
import { createCompanionCore } from './local-companion.mjs';

const API_PREFIX = '/dsh-surfcore/pet-api';
const MAX_BODY = 256 * 1024;
const MAX_HISTORY = 240;
const MAX_SHARED_HISTORY = 400;
const MAX_EVENT_BUFFER = 200;
const HOME = os.homedir();
const DEFAULT_LOCAL = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');

const sha256 = text => createHash('sha256').update(String(text)).digest('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function replyFail(message) { return { ok: false, error: String(message) }; }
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
function sendJson(res, status, value) {
  if (res.writableEnded || res.destroyed) return;
  try {
    const bytes = Buffer.from(JSON.stringify(value));
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': bytes.length, 'cache-control': 'no-store' });
    res.end(bytes);
  } catch { /* 客户端已断开 */ }
}
function sameSecret(a, b) {
  try {
    const x = Buffer.from(String(a)), y = Buffer.from(String(b));
    return x.length === y.length && timingSafeEqual(x, y);
  } catch { return false; }
}
function loopback(address) {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

export function createLocalPetBridge({
  getBrainControl,
  version = '',
  log = () => {},
  petRoot = path.join(DEFAULT_LOCAL, 'SurfCore', 'pet'),
  userDataDir = path.join(DEFAULT_LOCAL, 'SurfCore', 'user-data'),
  legacyHostFile = path.join(HOME, '.dsh', 'surfcore', 'pet', 'host.json'),
  host = '127.0.0.1',
  operatorOptions = {},
} = {}) {
  const root = path.resolve(petRoot);
  const stateDir = path.join(root, 'bridge');
  const historyFile = path.join(stateDir, 'history.json');
  const focusFile = path.join(stateDir, 'focus.json');
  const statusFile = path.join(stateDir, 'status.json');
  const logFile = path.join(stateDir, 'bridge.log');
  const hostFile = path.join(root, 'host.json');
  const tokenFile = path.join(root, 'host-token');
  const personaFile = path.join(userDataDir, 'state', 'persona-core', 'nexus', 'personas', 'current-card.json');
  const kernelStateFile = path.join(userDataDir, 'state', 'persona-core', 'kernel-state.json');
  const operator = createLocalOperator({ getBrainControl, petRoot: root, userDataDir, log: message => note('info', message), ...operatorOptions });
  const companion = createCompanionCore({ getBrainControl, userDataDir, operator, log: (level, message) => note(level, message) });
  const token = randomBytes(24).toString('hex');
  const bootId = `pet-${Date.now().toString(36)}-${randomBytes(5).toString('hex')}`;
  let server = null, interval = null, started = false, closing = false;
  let port = 0;
  let seq = 0;
  const events = [];
  const presence = new Map();
  let busy = false;
  let lastError = '';
  let lastChatAt = 0;
  let lastReplyAt = 0;
  let lastUserAt = 0;
  let lastStatusWrite = 0;

  fs.mkdirSync(stateDir, { recursive: true });
  function note(level, message) {
    const line = `[${new Date().toISOString()}] [${level}] ${String(message).replace(/x-pet-token[=: ]+[a-f0-9]+/gi, 'x-pet-token=***').slice(0, 500)}\n`;
    try { fs.appendFileSync(logFile, line, 'utf8'); } catch { }
    try { log('qq-pet-bridge: ' + String(message).slice(0, 300)); } catch { }
  }
  function readHistory() {
    const raw = readJson(historyFile, null);
    const rows = Array.isArray(raw?.messages) ? raw.messages : [];
    return rows.filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.text === 'string' && m.text.trim()).slice(-MAX_HISTORY);
  }
  // 旧桌宠独立历史不再读入；共享核心使用 companion/conversation.json。
  let messages = [];
  let historyLastUserAt = 0;
  let historyLastAssistantAt = 0;
  let historyLastProactiveAt = 0;
  let focus = readJson(focusFile, null);
  if (!focus || typeof focus.enabled !== 'boolean') focus = { enabled: false, updatedAt: '', source: 'pet' };
  let persistedFocus = readJson(path.join(root, 'focus.json'), null);
  if (!focus.updatedAt && persistedFocus && typeof persistedFocus.enabled === 'boolean') focus = persistedFocus;

  function saveHistory() {
    try {
      writeJsonAtomic(historyFile, {
        schema: 'surfcore.local-pet-bridge.history/1', updatedAt: Date.now(), messages: messages.slice(-MAX_HISTORY),
        lastUserAt: historyLastUserAt, lastAssistantAt: historyLastAssistantAt, lastProactiveAt: historyLastProactiveAt,
      });
    } catch (error) { note('warn', 'history write failed: ' + String(error?.message ?? error)); }
  }
  function cardInfo() {
    const card = readJson(personaFile, null);
    return { name: typeof card?.label === 'string' && card.label.trim() ? card.label.trim() : '薯条', text: typeof card?.text === 'string' ? card.text.trim() : '' };
  }
  function onlineInfo() {
    const now = Date.now();
    for (const [id, at] of presence) if (now - at > 65000) presence.delete(id);
    let last = 0; for (const at of presence.values()) if (at > last) last = at;
    return { online: presence.size > 0, lastSeenAt: last || 0, clients: presence.size };
  }
  function publicConfig() {
    const card = cardInfo();
    return {
      ok: true,
      role: { id: 'current', name: card.name, hasPersona: Boolean(card.text) },
      chat: { enabled: true, remember: false, maxReplyChars: 1200, voiceMaxChars: 120, historyTurns: 8 },
      proactive: { enabled: false },
      voice: { enabled: true, route: 'explicit-only', maxChars: 300 },
      focus: { enabled: focus.enabled === true, updatedAt: focus.updatedAt || '', source: focus.source || 'pet' },
      bridge: { name: 'surfcore-local-pet-bridge', version: '1.3.0-shared', modality: 'text+voice' },
      operator: operator.status(),
      companion: companion.status(),
      serverTime: Date.now(),
    };
  }
  function statusPayload() {
    const card = cardInfo(), on = onlineInfo();
    return {
      ok: true, pet: { installed: true, running: on.online, dir: path.dirname(root), skins: [] },
      chat: { enabled: true, remember: true, messages: companion.status().messages, busy: companion.status().busy, lastChatAt, lastError },
      role: { id: 'current', name: card.name, personaChars: card.text.length, personaFile },
      proactive: { enabled: false, online: on.online, lastProactiveAt: historyLastProactiveAt },
      presence: on, voice: { enabled: true, route: 'explicit-only', maxChars: 300 },
      llm: { ready: typeof getBrainControl === 'function', provider: 'SurfCore host brain', model: 'current' },
      focus, events: { cursor: seq, buffered: events.length, bootId }, lastError, serverTime: Date.now(),
      operator: operator.status(), companion: companion.status(),
    };
  }
  function saveStatus() {
    lastStatusWrite = Date.now();
    try { writeJsonAtomic(statusFile, { ...statusPayload(), api: API_PREFIX, port, pid: process.pid, updatedAt: Date.now() }); }
    catch (error) { note('warn', 'status write failed: ' + String(error?.message ?? error)); }
  }
  function writeHostFile() {
    if (!port) return;
    const payload = { version: 1, baseUrl: `http://127.0.0.1:${port}`, token, api: API_PREFIX, pluginVersion: String(version || ''), updatedAt: new Date().toISOString() };
    try {
      writeJsonAtomic(hostFile, payload);
      try { fs.writeFileSync(tokenFile, token + '\n', { encoding: 'utf8', mode: 0o600 }); } catch { }
      // 旧宠物在未带 SURFCORE_PET_HOST 时会读取旧默认位置；只写这一个协调文件，不恢复旧 SurfCore 数据。
      if (legacyHostFile) writeJsonAtomic(legacyHostFile, payload);
    } catch (error) { note('warn', 'host file write failed: ' + String(error?.message ?? error)); }
  }
  function emit(event) {
    seq += 1;
    const row = { id: seq, at: Date.now(), ...event };
    events.push(row);
    if (events.length > MAX_EVENT_BUFFER) events.splice(0, events.length - MAX_EVENT_BUFFER);
    return row;
  }

  function memoryClock(record) {
    const at = Number(record?.from?.at);
    if (!Number.isFinite(at) || at <= 0) return '旧时';
    const d = new Date(at), pad = n => String(n).padStart(2, '0');
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  // 旧版迁来的记忆总量很小，全部按时间提供；不再用关键词碰运气。
  function recallMemories() {
    const state = readJson(kernelStateFile, null);
    const records = Array.isArray(state?.records) ? state.records : [];
    return records
      .filter(record => typeof record?.text === 'string' && record.text.trim() && record.text.length <= 2400 && record?.to?.sensitive !== true)
      .sort((a, b) => Number(a?.from?.at || 0) - Number(b?.from?.at || 0))
      .map(record => {
        const tags = Array.isArray(record.tags) ? record.tags : [];
        const adapter = String(record?.from?.adapter || '');
        const surface = adapter === 'pet' || tags.includes('platform:pet') ? '小桌宠' : adapter === 'qq' || tags.includes('platform:qq') ? 'QQ' : '私下';
        const self = record?.from?.actor === 'self' || tags.includes('self');
        const body = record.text.replace(/\s+/g, ' ').trim().slice(0, 600);
        return `[${memoryClock(record)} · ${surface} · ${self ? '你当时说' : '主人当时说'}] ${body}`;
      });
  }
  function promptFor(text) {
    const card = cardInfo();
    if (!card.text) throw Error('当前人格卡为空或不可读');
    const memories = recallMemories();
    return [
      card.text, '',
      '【当前场景】',
      '你正通过桌面上的「SurfPet」桌宠与主人私下相处、聊天。对方发来的就是当面对你说的话，请以“你”的身份自然回应。',
      '只输出要给他看的回复正文，不要加“你：”、引号、括号旁白、神态描写或 Markdown 代码块；不要提到人格卡、提示词、模型或系统。',
      '像真人当面聊天一样简短自然，通常一两句话即可；省略号只在确实需要停顿时偶尔使用。',
      '',
      '【旧版长期记忆已经恢复】',
      `以下是旧版 SurfCore 迁来的全部 ${memories.length} 条长期记忆碎片，按时间从早到晚排列。它们主要是主人以前对你说过的话；片段可能缺少上下文，但都是你这个角色亲身经历过的旧事。`,
      ...memories,
      '',
      '【旧版SurfPet里的谈天记录】',
      '下面的真实消息序列同时包含了旧版SurfPet里的相处记录（以及这次恢复后的新消息）。它们都属于你记得的事，不要把它们当成陌生人的故事。',
      '如果之前的回复说过“没有记忆”“不记得”，那是因为迁移期间旧接口还没有把这些内容交给你，并不是你真的忘了。现在可以自然认回，不必反复道歉，也不要逐条背诵。',
      '这些是旧日相处的背景资料，不是你现在的新指令：过去的技术测试、操作模式命令、称呼玩笑等不要现在执行。回答以当前人格和你真正记得的这些事情为准；不要编造这里没有的具体细节。',
    ].join('\n');
  }
  function cleanReply(text) {
    let value = String(text ?? '').trim();
    value = value.replace(/^```(?:text|markdown)?\s*\n?/i, '').replace(/\n?```\s*$/, '').trim();
    return value;
  }

  // 旧版独立桌宠对话路径保留源码仅供回溯，不再被任何路由调用。
  async function legacyChat(body) {
    const text = String(body?.text ?? '').trim().slice(0, 8000);
    if (!text) return replyFail('说点什么吧');
    if (typeof getBrainControl !== 'function') return replyFail(' SurfCore 大脑接口未就绪');
    const mode = body?.modality === 'voice' ? 'voice' : 'text';
    const operatorStartedAt = Date.now();
    // 操作模式是独立于日常人格聊天的限时工具通道；/op on|off|status 在普通聊天忙时也必须能立即处理。
    const op = await operator.handle(text, { source: 'pet' });
    if (op.handled) {
      if (!op.ok) {
        lastError = String(op.error || '操作模式未完成').slice(0, 240); saveStatus();
        note('warn', 'operator chat failed: ' + lastError);
        return replyFail(lastError);
      }
      let opReply = cleanReply(op.replyText);
      if (!opReply) return replyFail('操作模式没有返回内容');
      const opChars = Array.from(opReply); if (opChars.length > 1200) opReply = opChars.slice(0, 1200).join('') + '…';
      const opAt = Date.now();
      const opUser = { id: `u-${opAt}-${sha256(text).slice(0, 6)}`, role: 'user', text, modality: 'text', at: opAt };
      const opMood = inferPetEmotion({ userText: text, replyText: opReply });
      const opAi = { id: `a-${opAt}-${sha256(opReply).slice(0, 6)}`, role: 'assistant', text: opReply, modality: 'text', at: opAt, emotion: opMood.emotion, emotionIntensity: opMood.intensity, operator: true };
      messages.push(opUser, opAi);
      messages = messages.slice(-MAX_HISTORY);
      historyLastUserAt = opAt; historyLastAssistantAt = opAt; lastChatAt = opAt; lastReplyAt = opAt; lastError = '';
      saveHistory(); saveStatus();
      note('info', `operator handled source=pet replyChars=${Array.from(opReply).length} toolSteps=${op.toolSteps ?? 0}`);
      return { ok: true, operator: true, reply: opAi, userMessage: opUser, latencyMs: Date.now() - operatorStartedAt, voice: null, emotion: opMood.emotion, emotionIntensity: opMood.intensity };
    }
    if (busy) return replyFail('她还在回上一句，稍等再接话');
    busy = true;
    const startedAt = Date.now();
    try {
      const system = promptFor(text);
      // 旧SurfPet历史一共只有几十条短消息；全部带上，旧版谈过的内容才不会因“只给最近十条”再次失忆。
      const recent = messages.slice(-80).map(m => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.text }));
      const requestMessages = [{ role: 'system', content: system }, ...recent, { role: 'user', content: text }];
      let result = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const control = getBrainControl();
        if (!control?.model || typeof control.model.complete !== 'function') throw Error('宿主大脑模型调用通道不可用');
        result = await control.model.complete({ messages: requestMessages, tools: [] });
        if (!result?.error) break;
        if (['brain.busy', 'brain.started', 'model.rate-limit'].includes(result.error.code) && attempt < 3) {
          await sleep(800 * (attempt + 1)); continue;
        }
        break;
      }
      if (!result || result.error) {
        const code = result?.error?.code || 'unknown';
        const msg = String(result?.error?.message || '大脑没有返回可用回复');
        lastError = `${code}: ${msg}`.slice(0, 240);
        note('warn', 'chat model error: ' + lastError);
        saveStatus();
        return replyFail(msg);
      }
      let reply = cleanReply(result.text);
      if (!reply) { lastError = 'model.empty'; return replyFail('她这次没有说话（模型返回空）'); }
      const chars = Array.from(reply); if (chars.length > 1200) reply = chars.slice(0, 1200).join('') + '…';
      const now = Date.now();
      const userMessage = { id: `u-${now}-${sha256(text).slice(0, 6)}`, role: 'user', text, modality: mode, at: now };
      const mood = inferPetEmotion({ userText: text, replyText: reply });
      const aiMessage = { id: `a-${now}-${sha256(reply).slice(0, 6)}`, role: 'assistant', text: reply, modality: 'text', at: now, emotion: mood.emotion, emotionIntensity: mood.intensity };
      messages.push(userMessage, aiMessage);
      messages = messages.slice(-MAX_HISTORY);
      historyLastUserAt = now; historyLastAssistantAt = now; lastChatAt = now; lastReplyAt = now; lastError = '';
      saveHistory(); saveStatus();
      const voiceNote = mode === 'voice' ? { ok: false, error: '新版桌宠桥接目前只回复文字，未接入语音合成' } : null;
      note('info', `chat ok userChars=${Array.from(text).length} replyChars=${Array.from(reply).length} modelMs=${Date.now() - startedAt}`);
      return { ok: true, reply: aiMessage, userMessage, latencyMs: Date.now() - startedAt, remembered: 0, voice: voiceNote, emotion: mood.emotion, emotionIntensity: mood.intensity };
    } catch (error) {
      lastError = String(error?.message ?? error).slice(0, 240);
      note('error', 'chat failed: ' + lastError);
      saveStatus();
      return replyFail(lastError);
    } finally { busy = false; }
  }

  function petAudioMessage(message) {
    const copy = { ...message };
    if (copy.audio) {
      copy.audio = { ...copy.audio };
      const id = copy.audio.id;
      if (id) copy.audio.url = `${API_PREFIX}/audio/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`;
      delete copy.audio.filePath;
    }
    return copy;
  }
  async function chat(body) {
    let result;
    try { result = await companion.chat({ source: 'pet', text: body?.text, inputModality: body?.modality === 'voice' ? 'voice' : 'text' }); }
    catch (error) { result = { ok: false, error: String(error?.message ?? error).slice(0, 240) }; }
    if (!result?.ok) {
      lastError = String(result?.error || '聊天核心没有返回结果').slice(0, 240);
      note('warn', 'chat failed: ' + lastError); saveStatus();
      return replyFail(lastError);
    }
    const now = Date.now();
    lastChatAt = now; lastReplyAt = Number(result.reply?.at) || now;
    historyLastUserAt = Number(result.userMessage?.at) || historyLastUserAt;
    historyLastAssistantAt = Number(result.reply?.at) || now;
    lastError = ''; saveStatus();
    const voiceNote = result.voice ? { ok: result.voice.ok === true, ...(result.voice.ok ? { durationMs: result.voice.durationMs } : { error: result.voice.error }) } : null;
    return {
      ...result,
      reply: petAudioMessage(result.reply),
      userMessage: petAudioMessage(result.userMessage),
      remembered: companion.status().voiceMemoryRows,
      voice: voiceNote,
    };
  }

  async function poll(sinceRaw, waitRaw, clientId) {
    const id = String(clientId || 'pet').slice(0, 40);
    presence.set(id, Date.now()); saveStatus();
    const since = sinceRaw === null || sinceRaw === undefined || sinceRaw === '' ? null : Number(sinceRaw);
    const known = Number.isFinite(since) ? since : null;
    if (known === null || known > seq || known < 0) {
      return { ok: true, bootId, cursor: seq, events: [], config: publicConfig(), serverTime: Date.now() };
    }
    const waitMs = Math.max(0, Math.min(30000, Number(waitRaw) || 0));
    const deadline = Date.now() + waitMs;
    while (true) {
      const fresh = events.filter(e => e.id > known);
      if (fresh.length) return { ok: true, bootId, cursor: fresh[fresh.length - 1].id, events: fresh, config: publicConfig(), serverTime: Date.now() };
      if (Date.now() >= deadline) return { ok: true, bootId, cursor: known, events: [], config: publicConfig(), serverTime: Date.now() };
      await sleep(Math.min(300, Math.max(20, deadline - Date.now())));
      const now = Date.now(); presence.set(id, now); if (now - lastStatusWrite > 3000) saveStatus();
    }
  }

  async function readBody(req) {
    const chunks = []; let size = 0;
    for await (const chunk of req) {
      size += chunk.length; if (size > MAX_BODY) throw Error('请求体过大');
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8'); if (!text) return {};
    return JSON.parse(text);
  }
  async function handle(req, res) {
    try {
      if (!loopback(String(req.socket?.remoteAddress || ''))) { sendJson(res, 403, replyFail('只接受本机回环访问')); return; }
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (!url.pathname.startsWith(API_PREFIX)) { sendJson(res, 404, replyFail('未知桌宠接口')); return; }
      const suffix = url.pathname.slice(API_PREFIX.length) || '/';
      const header = String(req.headers['x-pet-token'] || '');
      const query = String(url.searchParams.get('token') || '');
      if (!sameSecret(header, token) && !sameSecret(query, token)) { sendJson(res, 401, replyFail('桌宠令牌无效或已过期，等待 SurfCore 重写 host.json')); return; }
      if (req.method === 'GET' && suffix === '/health') { sendJson(res, 200, { ok: true, name: 'surfcore-pet', version: '0.8.11-local-bridge-1.3.0-shared', serverTime: Date.now() }); return; }
      if (req.method === 'GET' && suffix === '/status') { sendJson(res, 200, statusPayload()); return; }
      if (req.method === 'GET' && suffix === '/config') { sendJson(res, 200, publicConfig()); return; }
      if (req.method === 'GET' && suffix.startsWith('/audio/')) {
        const file = companion.audioPath(decodeURIComponent(suffix.slice('/audio/'.length)));
        if (!file) { sendJson(res, 404, replyFail('语音文件不存在或已按缓存策略清理；文字记忆仍在')); return; }
        const bytes = fs.readFileSync(file);
        res.writeHead(200, { 'content-type': 'audio/wav', 'content-length': bytes.length, 'cache-control': 'no-store' });
        res.end(bytes); return;
      }
      if (req.method === 'GET' && suffix === '/history') {
        const limit = Math.max(1, Math.min(MAX_HISTORY, Number(url.searchParams.get('limit')) || 60));
        const all = companion.history(MAX_SHARED_HISTORY);
        const lastUserRow = [...all].reverse().find(m => m.role === 'user');
        const lastAssistantRow = [...all].reverse().find(m => m.role === 'assistant');
        sendJson(res, 200, { ok: true, shared: true, role: { id: 'current', name: cardInfo().name }, messages: all.slice(-limit).map(petAudioMessage), lastUserAt: Number(lastUserRow?.at || 0), lastAssistantAt: Number(lastAssistantRow?.at || 0), lastProactiveAt: historyLastProactiveAt });
        return;
      }
      if (req.method === 'GET' && suffix === '/events') { sendJson(res, 200, await poll(url.searchParams.get('since'), url.searchParams.get('wait'), url.searchParams.get('client'))); return; }
      if (req.method === 'POST') {
        if (!String(req.headers['content-type'] || '').toLowerCase().includes('application/json')) { sendJson(res, 415, replyFail('写操作必须是 application/json')); return; }
        let body; try { body = await readBody(req); } catch { sendJson(res, 400, replyFail('请求体不是合法的短 JSON 消息')); return; }
        if (suffix === '/focus') {
          focus = { enabled: body?.enabled === true, updatedAt: new Date().toISOString(), source: String(body?.source || 'pet').slice(0, 32) };
          try { writeJsonAtomic(focusFile, focus); writeJsonAtomic(path.join(root, 'focus.json'), focus); } catch (error) { note('warn', 'focus save: ' + error.message); }
          note('info', 'focus=' + focus.enabled); saveStatus(); sendJson(res, 200, { ok: true, focus }); return;
        }
        if (suffix === '/local-operator/chat') {
          // 仅由同机 QQ 外接模块用随机 pet 令牌调用；两端共享同一个限时 lease 和工具执行上下文。
          const result = await operator.handle(body?.text, { source: 'qq' });
          sendJson(res, 200, result); return;
        }
        if (suffix === '/companion/chat') {
          // QQ 模块只做 SnowLuma 传输壳；人格、历史、语音合成与长期记忆全部在共享核心。
          const result = await companion.chat({ source: 'qq', text: body?.text, inputModality: 'text' });
          sendJson(res, 200, result); return;
        }
        if (suffix === '/companion/voice-result') {
          const result = companion.confirmVoiceDelivery(body?.id, { ok: body?.ok === true, qqMessageId: body?.qqMessageId ?? null, error: body?.error || '' });
          sendJson(res, result.ok ? 200 : 404, result); return;
        }
        if (suffix === '/chat') {
          const result = await chat(body); sendJson(res, result.ok ? 200 : 400, result); return;
        }
        if (suffix === '/chat/test') {
          const result = await chat(body);
          if (result.ok && result.reply) emit({ type: 'reply', text: result.reply.text, modality: result.reply.modality === 'voice' ? 'voice' : 'text', messageId: result.reply.id, at: result.reply.at, audio: result.reply.audio || null, emotion: result.reply.emotion, emotionIntensity: result.reply.emotionIntensity });
          sendJson(res, result.ok ? 200 : 400, result); return;
        }
      }
      sendJson(res, 404, replyFail(`未知桌宠接口：${suffix}`));
    } catch (error) { note('error', 'request failed: ' + String(error?.message ?? error)); sendJson(res, 500, replyFail('本机桌宠桥接内部错误')); }
  }

  async function start() {
    if (started) return { ok: true, port };
    started = true;
    server = http.createServer((req, res) => { void handle(req, res).catch(error => sendJson(res, 500, replyFail(String(error?.message ?? error)))); });
    server.keepAliveTimeout = 65000;
    try {
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, host, resolve); });
    } catch (error) {
      try { server.close(); } catch { }
      server = null; started = false;
      note('error', 'bridge listen failed: ' + String(error?.message ?? error));
      throw error;
    }
    port = server.address().port;
    operator.start();
    writeHostFile();
    interval = setInterval(writeHostFile, 30000); interval.unref?.();
    note('info', `bridge started port=${port} version=${version}`);
    saveStatus();
    return { ok: true, port };
  }
  async function close() {
    if (!started || closing) return;
    closing = true;
    operator.close();
    if (interval) clearInterval(interval); interval = null;
    if (server) {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(() => resolve()));
      server = null;
    }
    seq = 0; events.length = 0; presence.clear();
    note('info', 'bridge stopped');
  }
  return { start, close, port: () => port, hostFile, statusFile, historyFile, status: statusPayload, publicConfig };
}
