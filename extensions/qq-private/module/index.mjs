// SnowLuma (OneBot v11) → SurfCore QQ 私聊外接模块。
// 仅处理配置中 ownerQQ 的私聊文本；不连接群、不处理通知/媒体。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LOCAL_APP_DATA = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const USER_DATA = path.join(LOCAL_APP_DATA, 'SurfCore', 'user-data');
const CONFIG_FILE = path.join(USER_DATA, 'qq-private.config.json');
const STATUS_FILE = path.join(USER_DATA, 'qq-private-status.json');
const PET_HOST_FILE = path.join(LOCAL_APP_DATA, 'SurfCore', 'pet', 'host.json');
const CHANNEL = 'private:owner';

function nowIso() { return new Date().toISOString(); }
function safeError(error) {
  const text = String(error?.message ?? error ?? 'unknown');
  return text.replace(/access_token=[^&\s]+/gi, 'access_token=***').slice(0, 500);
}
function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}
function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { return fallback; }
}

export function createPrivateQqService({ dataDir } = {}) {
  const serviceDir = path.resolve(dataDir || path.join(USER_DATA, 'qq-private-data'));
  const logFile = path.join(serviceDir, 'qq-private.log');
  fs.mkdirSync(serviceDir, { recursive: true });

  let ctx = null;
  let receiver = null;
  let stopped = true;
  let queue = Promise.resolve();
  let dedupe = new Map();
  let status = {
    schema: 'surfcore.qq-private.status/1', state: 'idle', connected: false, loggedIn: false,
    account: null, connectedAt: null, lastHeartbeatAt: null, lastIncomingAt: null,
    lastReplyAt: null, lastError: null, received: 0, replied: 0, failed: 0,
    lastMessageId: null, ownerQQ: null,
    voiceReplies: 0, lastVoiceAt: null, lastVoiceError: null,
  };

  function log(level, message) {
    const line = `${nowIso()} [${level}] ${safeError(message)}\n`;
    try { fs.appendFileSync(logFile, line, 'utf8'); } catch { /* 日志失败不阻断业务 */ }
    try { ctx?.log?.(level, `qq-private: ${safeError(message)}`); } catch { /* 宿主日志可选 */ }
  }
  function publish(patch = {}) {
    status = { ...status, ...patch };
    try { writeJsonAtomic(STATUS_FILE, status); } catch (error) { log('warn', `status write: ${safeError(error)}`); }
  }
  function config() {
    const cfg = readJson(CONFIG_FILE, null);
    if (!cfg || typeof cfg !== 'object') throw Error('缺少 qq-private.config.json');
    for (const key of ['wsUrl', 'httpUrl', 'ownerQQ']) {
      if (typeof cfg[key] !== 'string' || !cfg[key].trim()) throw Error(`qq-private 配置缺少 ${key}`);
    }
    return {
      wsUrl: cfg.wsUrl.trim(), httpUrl: cfg.httpUrl.trim().replace(/\/+$/, ''),
      accessToken: typeof cfg.accessToken === 'string' ? cfg.accessToken : '',
      wsAccessToken: typeof cfg.wsAccessToken === 'string' ? cfg.wsAccessToken : '',
      ownerQQ: cfg.ownerQQ.trim(), botQQ: typeof cfg.botQQ === 'string' ? cfg.botQQ.trim() : '',
      maxHistoryMessages: Number.isInteger(cfg.maxHistoryMessages) && cfg.maxHistoryMessages >= 0 && cfg.maxHistoryMessages <= 64 ? cfg.maxHistoryMessages : 16,
      maxReplyChars: Number.isInteger(cfg.maxReplyChars) && cfg.maxReplyChars >= 100 && cfg.maxReplyChars <= 2000 ? cfg.maxReplyChars : 500,
      replyContext: typeof cfg.replyContext === 'string' ? cfg.replyContext.slice(0, 4000) : '',
    };
  }

  async function oneBot(cfg, action, params = {}, timeoutMs = 15000) {
    try {
      const response = await fetch(`${cfg.httpUrl}/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(cfg.accessToken ? { authorization: `Bearer ${cfg.accessToken}` } : {}) },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = await response.json().catch(() => ({}));
      if (!response.ok || body?.status === 'failed' || (body?.retcode !== undefined && body.retcode !== 0)) {
        return { ok: false, error: `OneBot ${action} 失败：HTTP ${response.status} retcode=${body?.retcode ?? '?'} ${String(body?.wording ?? body?.message ?? '').slice(0, 160)}` };
      }
      return { ok: true, data: body?.data ?? null };
    } catch (error) {
      const text = safeError(error);
      return { ok: false, error: `OneBot ${action} 请求异常：${/timeout|abort/i.test(text) ? '超时（结果未知）' : text}` };
    }
  }

  async function refreshLogin() {
    let cfg;
    try { cfg = config(); } catch (error) { publish({ loggedIn: false, lastError: safeError(error) }); return false; }
    const result = await oneBot(cfg, 'get_login_info', {}, 4000);
    if (!result.ok) { publish({ loggedIn: false, account: null, ownerQQ: cfg.ownerQQ, lastError: result.error }); return false; }
    const account = result.data ? { userId: String(result.data.user_id ?? ''), nickname: String(result.data.nickname ?? '') } : null;
    const loggedIn = Boolean(account?.userId);
    const wrongBot = Boolean(cfg.botQQ && loggedIn && account.userId !== cfg.botQQ);
    publish({
      loggedIn: loggedIn && !wrongBot, account: wrongBot ? null : account,
      ownerQQ: cfg.ownerQQ, lastHeartbeatAt: nowIso(),
      lastError: wrongBot ? `登录账号与预期机器人 QQ 不一致（期望 ${cfg.botQQ}）` : (loggedIn ? null : 'OneBot 未报告已登录账号'),
    });
    return loggedIn && !wrongBot;
  }

  function withToken(url, accessToken) {
    if (!accessToken || /[?&]access_token=/.test(url)) return url;
    return `${url}${url.includes('?') ? '&' : '?'}access_token=${encodeURIComponent(accessToken)}`;
  }

  function scheduleReconnect() {
    if (stopped || !receiver) return;
    const delay = Math.min(30000, 1000 * (2 ** receiver.attempts));
    receiver.attempts += 1;
    clearTimeout(receiver.retryTimer);
    receiver.retryTimer = setTimeout(() => { if (!stopped) connect(); }, delay);
    receiver.retryTimer.unref?.();
  }

  function connect() {
    if (stopped || !receiver) return;
    let cfg;
    try { cfg = config(); }
    catch (error) { publish({ connected: false, lastError: safeError(error) }); scheduleReconnect(); return; }
    let ws;
    // SnowLuma 的 OneBot HTTP 与 WS 服务器各自有独立的 accessToken，不能混用。
    try { ws = new WebSocket(withToken(cfg.wsUrl, cfg.wsAccessToken || cfg.accessToken)); }
    catch (error) { publish({ connected: false, lastError: `WebSocket 构造失败：${safeError(error)}` }); scheduleReconnect(); return; }
    receiver.ws = ws;
    receiver.attempts = receiver.attempts || 0;
    ws.addEventListener('open', () => {
      if (stopped || receiver?.ws !== ws) return;
      receiver.connected = true; receiver.attempts = 0; receiver.lastBeatAt = Date.now();
      publish({ state: 'running', connected: true, connectedAt: nowIso(), lastError: null });
      log('info', 'SnowLuma OneBot WebSocket 已连接');
      void refreshLogin().catch((error) => publish({ lastError: safeError(error) }));
    });
    ws.addEventListener('message', (event) => {
      if (stopped || receiver?.ws !== ws) return;
      let raw; try { raw = JSON.parse(typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8')); }
      catch { return; }
      handleFrame(raw);
    });
    ws.addEventListener('error', () => { if (!stopped && receiver?.ws === ws) publish({ lastError: 'WebSocket 连接错误' }); });
    ws.addEventListener('close', () => {
      if (receiver?.ws !== ws) return;
      receiver.connected = false; receiver.ws = null;
      if (stopped) return;
      publish({ connected: false, loggedIn: false, state: 'reconnecting' });
      log('warn', 'SnowLuma WebSocket 已断开，将自动重连');
      scheduleReconnect();
    });
  }

  function handleFrame(raw) {
    if (!raw || typeof raw !== 'object') return;
    if (raw.post_type === 'meta_event') {
      if (receiver) receiver.lastBeatAt = Date.now();
      return;
    }
    if (raw.post_type !== 'message' || raw.message_type !== 'private') return; // 仅私聊，不接群聊。
    let cfg; try { cfg = config(); } catch { return; }
    const sender = String(raw.user_id ?? '');
    const self = String(raw.self_id ?? '');
    if (!sender || sender !== cfg.ownerQQ || sender === self) return;
    if (cfg.botQQ && self !== cfg.botQQ) {
      publish({ lastError: `收到非预期机器人账号 ${self} 的私聊事件，已忽略` });
      return;
    }
    const messageId = String(raw.message_id ?? '');
    if (messageId) {
      if (dedupe.has(messageId)) return;
      dedupe.set(messageId, Date.now());
      while (dedupe.size > 500) dedupe.delete(dedupe.keys().next().value);
    }
    const text = extractText(raw);
    if (!text) return;
    publish({ lastIncomingAt: nowIso(), received: (status.received || 0) + 1, lastMessageId: messageId || null });
    const incoming = { raw, cfg, text, messageId: messageId || `local-${Date.now()}` };
    queue = queue.then(() => respondTo(incoming)).catch((error) => {
      publish({ failed: (status.failed || 0) + 1, lastError: safeError(error) });
      log('error', `处理私聊失败：${safeError(error)}`);
    });
  }

  function extractText(raw) {
    let text = '';
    if (Array.isArray(raw.message)) {
      for (const segment of raw.message) {
        if (segment?.type === 'text') text += String(segment.data?.text ?? '');
        else if (segment?.type === 'face') text += '[表情]';
      }
    }
    if (!text.trim()) text = String(raw.raw_message ?? raw.message ?? '');
    // 只保留纯文字聊天；OneBot 的 CQ 码/图片引用不在这里展开。
    return text.replace(/\r\n/g, '\n').trim().slice(0, 8000);
  }

  async function companionRequest(suffix, body, timeoutMs = 240000) {
    const host = readJson(PET_HOST_FILE, null);
    if (!host || typeof host.baseUrl !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+$/.test(host.baseUrl) || typeof host.token !== 'string' || typeof host.api !== 'string' || !host.api.startsWith('/')) {
      throw Error('找不到 SurfCore 共享对话核心（host.json 未就绪）');
    }
    let response;
    try {
      response = await fetch(host.baseUrl + host.api + suffix, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-pet-token': host.token },
        body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) { throw Error(`共享对话核心请求异常：${safeError(error)}`); }
    const data = await response.json().catch(() => null);
    if (!data) throw Error(`共享对话核心 HTTP ${response.status} 没有返回数据`);
    return data;
  }
  async function confirmCompanionVoice(id, info) {
    let last;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        last = await companionRequest('/companion/voice-result', { id, ...info }, 30000);
        if (last?.ok) return last;
      } catch (error) { last = { ok: false, error: safeError(error) }; }
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 500 * (attempt + 1)));
    }
    return last || { ok: false, error: '语音投递确认失败' };
  }
  async function sendQqText(cfg, text) {
    let lastId = null, count = 0;
    for (const part of splitForQq(text, cfg.maxReplyChars)) {
      const sent = await oneBot(cfg, 'send_private_msg', { user_id: Number(cfg.ownerQQ), message: [{ type: 'text', data: { text: part } }] }, 20000);
      if (!sent.ok) throw Error(sent.error);
      lastId = sent.data?.message_id ?? null; count += 1;
    }
    return { lastId, count };
  }

  // QQ 只是传输壳：不再读旧记忆、不自己拼人格提示、不单独做语音合成都走共享核心。
  async function respondTo({ raw, cfg, text, messageId }) {
    try {
      const receipt = await ctx?.emit?.({
        type: 'qq.private.message', source: 'user', externalId: `qq-${messageId}`,
        from: { channel: CHANNEL, kind: 'private', actor: cfg.ownerQQ, at: raw.time ? Number(raw.time) * 1000 : Date.now() },
        text, media: [], to: { owner: true },
      });
      if (receipt?.ok === false) log('warn', `SurfCore 事件收件未确认：${receipt?.error?.code ?? 'unknown'}`);
    } catch (error) { log('warn', `SurfCore 事件收件异常：${safeError(error)}`); }

    let result;
    try { result = await companionRequest('/companion/chat', { text }, 240000); }
    catch (error) { throw Error(`共享对话核心不可用：${safeError(error)}`); }
    if (!result?.ok || !result.reply) throw Error(String(result?.error || '共享对话核心没有返回回复'));
    const assistant = result.reply;
    let sentCount = 0, lastId = null, voiceDelivered = false, voiceFailure = null;
    if (assistant.modality === 'voice' && result.voice?.ok) {
      const sent = await oneBot(cfg, 'send_private_msg', {
        user_id: Number(cfg.ownerQQ), message: [{ type: 'record', data: { file: result.voice.filePath } }],
      }, Number(result.voice.sendTimeoutMs) || 120000);
      if (sent.ok) {
        lastId = sent.data?.message_id ?? null; sentCount = 1; voiceDelivered = true;
        const ack = await confirmCompanionVoice(assistant.id, { ok: true, qqMessageId: lastId });
        if (!ack.ok) log('warn', `QQ 语音已发送，但共享记忆确认失败：${safeError(ack.error || 'unknown')}`);
        publish({ voiceReplies: (status.voiceReplies || 0) + 1, lastVoiceAt: nowIso(), lastVoiceError: null });
        log('info', `已通过共享核心用 GPT-SoVITS 语音回复私聊（${Math.round(Number(result.voice.durationMs || 0) / 1000)} 秒，大脑+合成 ${Date.now() - (raw.time ? Number(raw.time) * 1000 : Date.now())}ms 内）`);
      } else {
        voiceFailure = sent.error;
        const downgraded = await confirmCompanionVoice(assistant.id, { ok: false, error: voiceFailure });
        const fallback = downgraded?.fallbackText || downgraded?.reply?.text || `（这次语音没发出来，先用文字回复你。）\n${assistant.originalText || assistant.text}`;
        const textSent = await sendQqText(cfg, fallback);
        sentCount = textSent.count; lastId = textSent.lastId;
        publish({ voiceFailed: (status.voiceFailed || 0) + 1, lastVoiceError: safeError(voiceFailure).slice(0, 300) });
        log('warn', `QQ 语音发送失败，已由共享核心回退文字：${safeError(voiceFailure)}`);
      }
    } else {
      if (result.voiceRequested && result.voice && result.voice.ok === false) {
        publish({ voiceFailed: (status.voiceFailed || 0) + 1, lastVoiceError: safeError(result.voice.error || '语音合成失败').slice(0, 300) });
        log('warn', `语音合成失败，共享核心已回退文字：${safeError(result.voice.error || 'unknown')}`);
      }
      const textSent = await sendQqText(cfg, assistant.text);
      sentCount = textSent.count; lastId = textSent.lastId;
    }
    publish({
      lastReplyAt: nowIso(), replied: (status.replied || 0) + 1, lastError: null,
      lastReplyId: lastId === null ? null : String(lastId),
    });
    if (sentCount === 0) throw Error('QQ 没有可发送的回复内容');
    return { reply: assistant.text, sent: sentCount, shared: true, ...(voiceDelivered ? { voiceDelivery: { kind: 'voice', durationMs: result.voice.durationMs } } : {}) };
  }

  function splitForQq(text, maxChars) {
    const chars = Array.from(String(text));
    if (chars.length <= maxChars) return [text];
    const out = [];
    let rest = chars;
    while (rest.length) {
      if (rest.length <= maxChars) { out.push(rest.join('')); break; }
      let cut = maxChars;
      for (let i = maxChars - 1; i >= Math.max(1, Math.floor(maxChars * 0.55)); i -= 1) {
        if ('\n。！？!?；;'.includes(rest[i - 1])) { cut = i; break; }
      }
      out.push(rest.slice(0, cut).join('').trim());
      rest = rest.slice(cut); while (rest[0] === '\n' || rest[0] === ' ') rest.shift();
    }
    return out.filter(Boolean);
  }

  async function send(intent = {}) {
    if (intent.kind === 'stay_silent') return { status: 'delivered' };
    if (intent.kind !== 'say') return { status: 'unsupported', error: { code: 'qq.private.only-text', message: '此私聊模块只支持发送文本', retryable: false } };
    let cfg;
    try { cfg = config(); } catch (error) { return { status: 'failed', error: { code: 'qq.private.config', message: safeError(error), retryable: false } }; }
    const target = String(intent.channel?.id ?? (typeof intent.channel === 'string' ? intent.channel : ''));
    if (target && target !== CHANNEL && target !== `private:${cfg.ownerQQ}`) return { status: 'failed', error: { code: 'qq.private.only-owner', message: '此模块只允许回复配置的主人私聊', retryable: false } };
    const text = String(intent.text ?? '').trim();
    if (!text) return { status: 'failed', error: { code: 'qq.private.empty', message: '内容为空', retryable: false } };
    let lastId = null;
    for (const part of splitForQq(text, cfg.maxReplyChars)) {
      const sent = await oneBot(cfg, 'send_private_msg', { user_id: Number(cfg.ownerQQ), message: [{ type: 'text', data: { text: part } }] }, 20000);
      if (!sent.ok) return { status: 'failed', error: { code: 'qq.private.send-failed', message: sent.error, retryable: true } };
      lastId = sent.data?.message_id ?? null;
    }
    return { status: 'delivered', ...(lastId === null ? {} : { externalId: String(lastId) }) };
  }

  function statusSnapshot() {
    return { ...status, configPresent: (() => { try { config(); return true; } catch { return false; } })() };
  }

  return {
    async open(context) {
      ctx = context; stopped = false;
      if (typeof WebSocket !== 'function') throw Error('当前 Node 环境没有 WebSocket');
      // 读一次配置，配置缺失应在启用时报出来而不是静默空转。
      config();
      receiver = { ws: null, attempts: 0, retryTimer: null, heartbeatTimer: null, connected: false, lastBeatAt: 0 };
      publish({ state: 'starting', connected: false, loggedIn: false, lastError: null });
      connect();
      receiver.heartbeatTimer = setInterval(() => {
        if (!stopped) void refreshLogin().catch((error) => publish({ lastError: safeError(error) }));
      }, 30000);
      receiver.heartbeatTimer.unref?.();
      void refreshLogin().catch((error) => publish({ lastError: safeError(error) }));
      log('info', 'QQ 私聊模块已打开');
      return { ok: true };
    },
    async close() {
      stopped = true;
      if (receiver) {
        clearTimeout(receiver.retryTimer); clearInterval(receiver.heartbeatTimer);
        const ws = receiver.ws; receiver.ws = null;
        try { ws?.close?.(); } catch { /* 已断开 */ }
      }
      receiver = null;
      publish({ state: 'stopped', connected: false, loggedIn: false });
      log('info', 'QQ 私聊模块已关闭');
      return { ok: true };
    },
    send,
    async health() {
      const snap = statusSnapshot();
      return { status: snap.loggedIn ? 'ok' : snap.connected ? 'degraded' : snap.state === 'running' ? 'degraded' : 'down', ...snap };
    },
    status: statusSnapshot,
  };
}
