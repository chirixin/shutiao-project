// 显式请求“发语音”时，调用本机 GPT-SoVITS v2ProPlus 生成 WAV。
// 平时普通聊天完全不经过这里；这里也不操作桌面 QQ，不会使用主人账号发消息。
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

const LOCAL_APP_DATA = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
const USER_DATA = path.join(LOCAL_APP_DATA, 'SurfCore', 'user-data');
export const DEFAULT_VOICE_CONFIG_FILE = path.join(USER_DATA, 'voice-tts.config.json');
export const DEFAULT_VOICE_DATA_DIR = path.join(USER_DATA, 'voice-tts');

function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { return fallback; }
}
function clampNumber(value, fallback, min, max) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}
function safeMessage(error) {
  return String(error?.message ?? error ?? 'unknown').replace(/Bearer\s+[^\s]+/gi, 'Bearer ***').slice(0, 300);
}

/**
 * 只有主人明确要求“发语音/用语音回复”时才为真；普通提及“语音”、问语音功能、
 * “不要发语音”等都不会触发。只做保守的命令句识别，不让大脑模型自行决定发语音。
 */
export function wantsVoiceReply(input) {
  let s = String(input ?? '').normalize('NFKC').trim().toLowerCase();
  s = s.replace(/^@?薯条[\s,，:：、!！。~～]*/i, '');
  s = s.replace(/\s+/g, '').replace(/[~～…]+/g, '').replace(/[。!！?？]+$/g, '');
  // 允许“那…”“那么…”“嗯…”等自然口语开头，后续仍按明确的语音请求判断。
  s = s.replace(/^(?:那么|那如果|那|所以|嗯|哦|噢|好吧|好的|好呀|好|行|然后|还有|对了|话说)[,，:：]?/u, '');
  // 允许先纠正一句再说请求：“不是，我是说…”“我的意思是…”“对，用语音…”。
  s = s.replace(/^(?:不是(?:是)?|不对|错了|我是说|我的意思是|就是说?|对|是的)[,，:：]?/u, '');
  s = s.replace(/^(?:就是|那就|那还是|还是|干脆|直接)[,，:：]?/u, '');
  // 主人也可能说“使用音频/声音/voice告诉她”，语义上是有声回复，统一到同一识别规则。
  s = s.replace(/音频(?:消息)?|语音消息|语音条|声音/g, '语音');
  if (!s || !/语音|voice/i.test(s)) return false;
  if (/(?:不要|别|不用|不需要|不想|先不|暂时不|别再|别用|不要用|禁止|省得|免得).{0,12}语音/.test(s)) return false;
  if (/语音.{0,10}(?:不要|别发|不用|不需要|算了|就免了)/.test(s)) return false;
  // 一段话可以先有背景再提要求，例如“我妹妹字写得很丑，用语音告诉她怎么练”。
  // 逐个子句检查，避免命令必须出现在整句开头；整句的否定判断已先执行。
  if (/[，,；;]/u.test(s)) {
    for (const clause of s.split(/[，,；;]/u)) {
      if (clause && clause !== s && clause.length <= 160 && wantsVoiceReply(clause)) return true;
    }
  }

  const lead = '^(?:(?:请|麻烦你?|帮我|帮忙|给我|你|要|想要|需要|得|再|就|快|赶紧|现在|顺便|试着)*)';
  const politeTail = '(?:给?我|听听|听一下|看看|呗|吧|呀|啊|啦|了|吗|么|嘛|行吗|行不行|好吗|好不好|可以吗|拜托了)*';
  const amount = '(?:一|1)?(?:个|条|段|句|点|些)?';
  const someAmount = '(?:一|1)?(?:个|条|段|句|点|些)';
  const direct = new RegExp(lead + '(?:给我|我)?(?:发|来|录|整|回)' + amount + '(?:语音(?:消息|条)?)' + politeTail + '$');
  if (direct.test(s)) return true;
  // “发条语音，再告诉我一次”“发个语音说晚安”等：前面已是明确发语音命令，允许同一句继续说要讲的内容。
  if (new RegExp(lead + '(?:给我|我)?(?:发|来|录|整)' + amount + '语音(?:消息|条)?(?:给?我)?(?:听听|听一下)?[，,。:：]?(?:再|然后|说|讲|告诉|内容|念|读|问|哄|叫).{1,80}$').test(s)) return true;
  // 带“能/可以”的问句至少要明确说出“发一条/给我”等请求对象，避免把“你可以发语音吗”这类能力提问当成要现在发声。
  const abilityLead = '^(?:你)?(?:能|可以|能否|能不能|可不可以|可不可以麻烦你|可以麻烦你|能麻烦你)';
  if (new RegExp(abilityLead + '(?:给我|帮我)?(?:发|来|录|整|回)' + someAmount + '语音(?:消息|条)?' + politeTail + '$').test(s)) return true;

  const withVoice = '(?:使用|用|拿|以|通过)?语音(?:消息)?';
  const voiceActions = '回复|回|说|讲|念|读|回答|发|聊|哄|叫|喊|介绍|解释|唱|播报|报|背|夸|吐槽|打招呼|问问|提醒|告诉|转告|教|指导|示范|朗读';
  const voiceAddress = '(?:来|给我|帮我|跟我|和我|对我说|对我|向|给(?:我|他|她|它)?)?';
  // 只有“用语音”“使用音频”几个字且没有否定，也视为明确要求有声回复。
  if (new RegExp(lead + withVoice + '(?:来|给?我|听听|听一下|一下|吧|呗|呀|啊|嘛|好吗|可以吗|拜托了)*$').test(s)) return true;
  const replyByVoice = new RegExp(lead + withVoice + voiceAddress + '(?:' + voiceActions + ')' + politeTail + '$');
  if (replyByVoice.test(s)) return true;
  if (new RegExp(abilityLead + '(?:给我)?' + withVoice + voiceAddress + '(?:' + voiceActions + ')(?:给?我)?' + politeTail + '$').test(s)) return true;
  // “那你能用语音介绍一下自己吗”“能不能用语音讲个故事”等：用语音+动作动词已明确，允许动作后的宾语或说明。
  if (new RegExp(abilityLead + '(?:给我|帮我)?' + withVoice + voiceAddress + '(?:' + voiceActions + ').{0,100}$').test(s)) return true;
  // “用语音说晚安给我听”“用语音说一句……”：语义词已经明确是语音，允许后面带要说的内容。
  if (new RegExp(lead + withVoice + voiceAddress + '(?:' + voiceActions + ').{0,100}$').test(s)) return true;
  // “语音回我”“语音发我”等省略“用”的说法。
  if (new RegExp(lead + '语音(?:消息)?(?:来)?(?:回复|回|发|说|讲|念|读|回答)' + politeTail + '$').test(s)) return true;

  // “我想听你的语音”“要一条语音”“能给我一条语音吗”
  if (new RegExp(lead + '(?:我)?(?:想|要|想要|想听|要听|能听|可以听|听听)(?:听|收到|要)?(?:你的|你的一条|你一个|一条|一个|一段|句|个)?语音(?:消息|条)?' + politeTail + '$').test(s)) return true;
  // “我想听你用语音介绍自己”“想让你语音讲个故事”
  if (new RegExp(lead + '(?:我)?(?:想|要|想要|希望)(?:听|让|请)?(?:你)?(?:用|拿|以)?语音(?:' + voiceActions + ').{0,100}$').test(s)) return true;
  return false;
}

export function createVoiceService({ configFile = DEFAULT_VOICE_CONFIG_FILE, audioDir = DEFAULT_VOICE_DATA_DIR, log = () => {} } = {}) {
  let lastError = '';
  let lastSpawnAt = 0;
  let lastDurationMs = null;
  let lastVoiceAt = null;
  let voiceReplies = 0;
  let voiceFailed = 0;

  function config() {
    const raw = readJson(configFile, null);
    if (!raw || typeof raw !== 'object') throw Error('缺少 voice-tts.config.json');
    if (raw.enabled !== true) throw Error('语音回复未启用');
    if (raw.mode !== 'explicit-only') throw Error('语音配置必须是 explicit-only（只响应明确请求）');
    if (typeof raw.rootDir !== 'string' || !path.isAbsolute(raw.rootDir)) throw Error('语音配置 rootDir 无效');
    if (typeof raw.referenceAudio !== 'string' || !path.isAbsolute(raw.referenceAudio)) throw Error('语音配置 referenceAudio 无效');
    if (typeof raw.referenceText !== 'string' || !raw.referenceText.trim()) throw Error('语音配置缺少 referenceText');
    const host = String(raw.host || '127.0.0.1');
    if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw Error('语音服务必须绑定本机回环地址');
    const port = Math.trunc(clampNumber(raw.port, 9880, 1024, 65535));
    const python = path.resolve(raw.rootDir, String(raw.pythonRelative || 'runtime/python.exe'));
    const apiScript = path.resolve(raw.rootDir, String(raw.apiScript || 'api_v2.py'));
    return {
      rootDir: raw.rootDir, python, apiScript,
      host, port, baseUrl: `http://${host === '::1' ? '[::1]' : host}:${port}`,
      referenceAudio: raw.referenceAudio, referenceText: raw.referenceText.trim(),
      promptLang: String(raw.promptLang || 'ja'), textLang: String(raw.textLang || 'zh'),
      speedFactor: clampNumber(raw.speedFactor, 1.0, 0.5, 2.0),
      startupTimeoutMs: Math.trunc(clampNumber(raw.startupTimeoutMs, 90000, 5000, 180000)),
      requestTimeoutMs: Math.trunc(clampNumber(raw.requestTimeoutMs, 120000, 10000, 300000)),
      sendTimeoutMs: Math.trunc(clampNumber(raw.sendTimeoutMs, 120000, 10000, 300000)),
      maxSpeechChars: Math.trunc(clampNumber(raw.maxSpeechChars, 300, 20, 600)),
      autoStart: raw.autoStart !== false,
      voiceLabel: String(raw.voiceLabel || 'configured-voice').slice(0, 120),
    };
  }

  async function probe(cfg) {
    try {
      const response = await fetch(cfg.baseUrl + '/docs', { signal: AbortSignal.timeout(1500) });
      try { await response.body?.cancel?.(); } catch { }
      return response.status >= 200 && response.status < 500;
    } catch { return false; }
  }
  function pidAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try { process.kill(pid, 0); return true; } catch { return false; }
  }
  function spawnServer(cfg) {
    if (!fs.existsSync(cfg.python)) throw Error('找不到 GPT-SoVITS 的运行环境 python.exe');
    if (!fs.existsSync(cfg.apiScript)) throw Error('找不到 GPT-SoVITS 的 api_v2.py');
    fs.mkdirSync(audioDir, { recursive: true });
    const pidFile = path.join(audioDir, 'gptsovits-api.pid');
    try {
      const oldPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (pidAlive(oldPid)) return false;
    } catch { }
    if (Date.now() - lastSpawnAt < 5000) return false;
    lastSpawnAt = Date.now();
    const outFile = path.join(audioDir, 'gptsovits-api.out.log');
    const errFile = path.join(audioDir, 'gptsovits-api.err.log');
    const outFd = fs.openSync(outFile, 'a');
    const errFd = fs.openSync(errFile, 'a');
    // 只让语音进程继承运行所需的普通环境，不把宿主令牌等敏感变量传给第三方脚本。
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(DSH_|DEEPSEEK|OPENAI|ANTHROPIC|SURFCORE_TTS_)|(?:TOKEN|SECRET|PASSWORD|COOKIE|CREDENTIAL)/i.test(key)));
    let child;
    try {
      child = spawn(cfg.python, ['-I', cfg.apiScript, '-a', cfg.host, '-p', String(cfg.port)], {
        cwd: cfg.rootDir, detached: true, windowsHide: true, stdio: ['ignore', outFd, errFd], env: { ...env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8' },
      });
    } finally { try { fs.closeSync(outFd); } catch { } try { fs.closeSync(errFd); } catch { } }
    if (!child.pid) throw Error('无法启动 GPT-SoVITS 语音服务');
    fs.writeFileSync(pidFile, String(child.pid), 'ascii');
    child.unref();
    log('info', `正在启动本机 GPT-SoVITS 语音服务 pid=${child.pid}`);
    return true;
  }
  async function ensureServer(cfg) {
    if (await probe(cfg)) return;
    if (!cfg.autoStart) throw Error('GPT-SoVITS 语音服务没有运行，且配置未允许自动启动');
    if (!fs.existsSync(cfg.referenceAudio)) throw Error('找不到已配置的参考音频');
    const started = spawnServer(cfg);
    if (!started && !pidAlive(Number((() => { try { return fs.readFileSync(path.join(audioDir, 'gptsovits-api.pid'), 'utf8').trim(); } catch { return ''; } })()))) {
      throw Error('GPT-SoVITS 语音服务启动失败');
    }
    const deadline = Date.now() + cfg.startupTimeoutMs;
    while (Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 500));
      if (await probe(cfg)) return;
    }
    throw Error('等待 GPT-SoVITS 语音服务就绪超时');
  }

  /** 把回复整理成适合朗读的中文短句；不适合朗读时明确失败，由 QQ 发送文字回退。 */
  function prepareSpeechText(reply, maxChars) {
    let s = String(reply ?? '').normalize('NFKC');
    if (/```/.test(s)) return { ok: false, error: '回复包含代码块，不适合朗读' };
    s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
    s = s.replace(/https?:\/\/\S+/gi, '链接');
    s = s.replace(/[*_`#>|~]+/g, '').replace(/[\u{1F000}-\u{1FAFF}\u2600-\u27BF\uFE0F\u200D]/gu, '');
    s = s.replace(/[\t ]+/g, ' ').replace(/\s*\n+\s*/g, '，').replace(/，{2,}/g, '，').replace(/^[，,。；：\s]+|[，,\s]+$/g, '').trim();
    if (!s) return { ok: false, error: '整理后没有可朗读的文字' };
    if (Array.from(s).length > maxChars) return { ok: false, error: `回复超过语音朗读上限 ${maxChars} 字` };
    return { ok: true, text: s };
  }
  function wavInfo(bytes) {
    if (!Buffer.isBuffer(bytes) || bytes.length < 44 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WAVE') return null;
    let off = 12, fmt = null, dataSize = 0;
    while (off + 8 <= bytes.length) {
      const id = bytes.toString('ascii', off, off + 4), size = bytes.readUInt32LE(off + 4), body = off + 8;
      if (id === 'fmt ' && size >= 16 && body + 16 <= bytes.length) fmt = { channels: bytes.readUInt16LE(body + 2), rate: bytes.readUInt32LE(body + 4), byteRate: bytes.readUInt32LE(body + 8), bits: bytes.readUInt16LE(body + 14) };
      else if (id === 'data') { dataSize = Math.min(size, Math.max(0, bytes.length - body)); break; }
      off = body + size + (size & 1);
    }
    if (!fmt || !dataSize || !fmt.rate || !fmt.channels || !fmt.byteRate) return null;
    return { ...fmt, dataSize, durationMs: Math.round(dataSize / fmt.byteRate * 1000) };
  }
  function cleanupAudio() {
    try {
      const files = fs.readdirSync(audioDir).filter(name => /^voice-\d+-[\w-]+\.wav$/.test(name)).map(name => ({ name, mtime: fs.statSync(path.join(audioDir, name)).mtimeMs })).sort((a, b) => b.mtime - a.mtime);
      for (const item of files.slice(30)) fs.unlinkSync(path.join(audioDir, item.name));
      for (const item of files.slice(0, 30)) if (Date.now() - item.mtime > 7 * 86400000) fs.unlinkSync(path.join(audioDir, item.name));
    } catch { }
  }
  async function synthesizeReply(reply) {
    const startedAt = Date.now();
    try {
      const cfg = config();
      if (!fs.existsSync(cfg.referenceAudio)) throw Error('找不到已配置的参考音频');
      const prepared = prepareSpeechText(reply, cfg.maxSpeechChars);
      if (!prepared.ok) throw Error(prepared.error);
      await ensureServer(cfg);
      const payload = {
        text: prepared.text, text_lang: cfg.textLang, ref_audio_path: cfg.referenceAudio,
        prompt_text: cfg.referenceText, prompt_lang: cfg.promptLang,
        text_split_method: 'cut5', batch_size: 1, speed_factor: cfg.speedFactor,
        split_bucket: true, return_fragment: false, seed: 42, parallel_infer: true,
        top_k: 5, top_p: 1.0, temperature: 1.0, repetition_penalty: 1.35, media_type: 'wav', streaming_mode: false,
      };
      const response = await fetch(cfg.baseUrl + '/tts', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(cfg.requestTimeoutMs) });
      if (!response.ok) {
        try { await response.body?.cancel?.(); } catch { }
        throw Error(`GPT-SoVITS 合成返回 HTTP ${response.status}`);
      }
      const bytes = Buffer.from(await response.arrayBuffer());
      const info = wavInfo(bytes);
      if (!info || info.durationMs < 200 || bytes.length > 20 * 1024 * 1024) throw Error('GPT-SoVITS 没有返回有效 WAV');
      fs.mkdirSync(audioDir, { recursive: true });
      const file = path.join(audioDir, `voice-${Date.now()}-${process.pid}.wav`);
      fs.writeFileSync(file, bytes, { flag: 'wx' });
      cleanupAudio();
      const result = { ok: true, filePath: file, durationMs: info.durationMs, sampleRate: info.rate, bytes: bytes.length, spokenText: prepared.text, elapsedMs: Date.now() - startedAt, sendTimeoutMs: cfg.sendTimeoutMs };
      lastDurationMs = result.durationMs; lastError = '';
      return result;
    } catch (error) {
      const message = safeMessage(error);
      lastError = message; voiceFailed += 1;
      log('warn', `GPT-SoVITS 语音合成失败：${message}`);
      return { ok: false, error: message, elapsedMs: Date.now() - startedAt };
    }
  }
  function noteVoiceSent(durationMs) {
    voiceReplies += 1; lastVoiceAt = new Date().toISOString(); lastError = ''; lastDurationMs = durationMs ?? lastDurationMs;
  }
  function noteVoiceFailed(error) {
    voiceFailed += 1; lastError = safeMessage(error);
  }
  function status() {
    let cfg = null, configured = false, error = null;
    try { cfg = config(); configured = true; } catch (e) { error = safeMessage(e); }
    return {
      enabled: configured, mode: 'explicit-only', configured, configError: error,
      provider: 'gpt-sovits', endpoint: cfg?.baseUrl ?? null, autoStart: cfg?.autoStart ?? false, voiceLabel: cfg?.voiceLabel ?? 'configured-voice',
      lastError: lastError || null, lastDurationMs, lastVoiceAt, voiceReplies, voiceFailed,
    };
  }
  return { config, probe: async () => { try { return await probe(config()); } catch { return false; } }, synthesizeReply, noteVoiceSent, noteVoiceFailed, status };
}
