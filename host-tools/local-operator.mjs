// SurfCore 0.8.11 local operator mode for the owner's QQ private chat and SurfPet.
// Default closed; explicit owner command opens a short, shared lease. While active,
// the model may request bounded PowerShell commands to carry out the owner's task.
// This is a local tool executor, not the old DSH Standard-session operator.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

const DEFAULT_MINUTES = 15;
const MAX_MINUTES = 120;
const MAX_OUTPUT_CHARS = 12000;
const MAX_STEPS = 8;
const MAX_RUN_MS = 150000;
const MAX_COMMAND_CHARS = 8000;
const CONVERSATION_LIMIT = 70;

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
function localTime(ms) {
  const d = new Date(ms), pad = n => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}
function remainingText(sec) {
  sec = Math.max(0, Math.ceil(sec));
  if (sec >= 60) return `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`;
  return `${sec} 秒`;
}
function clip(text) {
  const value = String(text ?? '');
  if (value.length <= MAX_OUTPUT_CHARS) return value;
  return value.slice(0, MAX_OUTPUT_CHARS) + `\n…（输出超过 ${MAX_OUTPUT_CHARS} 字符，已截断；原长 ${value.length}）`;
}

export function createLocalOperator({
  getBrainControl,
  petRoot = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'SurfCore', 'pet'),
  userDataDir = path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'SurfCore', 'user-data'),
  workspaceRoot = path.join(os.homedir(), 'Documents', 'deepseek-harness', 'default-workspace'),
  log = () => {},
} = {}) {
  const stateDir = path.join(petRoot, 'bridge');
  const leaseFile = path.join(stateDir, 'operator-lease.json');
  const auditFile = path.join(stateDir, 'operator-audit.jsonl');
  const configFile = path.join(stateDir, 'operator-config.json');
  const personaFile = path.join(userDataDir, 'state', 'persona-core', 'nexus', 'personas', 'current-card.json');
  const qqConfigFile = path.join(userDataDir, 'qq-private.config.json');
  fs.mkdirSync(stateDir, { recursive: true });
  let config = readJson(configFile, null);
  if (!config || typeof config !== 'object') {
    config = {
      schema: 'surfcore.local-operator.config/1', defaultMinutes: DEFAULT_MINUTES, maxMinutes: MAX_MINUTES,
      commandTimeoutMs: 45000, maxSteps: MAX_STEPS, maxRunMs: MAX_RUN_MS, maxOutputChars: MAX_OUTPUT_CHARS,
      maxUploadBytes: 25 * 1024 * 1024,
      workingDirectory: fs.existsSync(workspaceRoot) ? workspaceRoot : os.homedir(),
    };
    try { writeJsonAtomic(configFile, config); } catch { }
  }
  const limits = {
    defaultMinutes: Math.max(1, Math.min(MAX_MINUTES, Number(config.defaultMinutes) || DEFAULT_MINUTES)),
    maxMinutes: Math.max(1, Math.min(MAX_MINUTES, Number(config.maxMinutes) || MAX_MINUTES)),
    commandTimeoutMs: Math.max(3000, Math.min(120000, Number(config.commandTimeoutMs) || 45000)),
    maxSteps: Math.max(1, Math.min(16, Number(config.maxSteps) || MAX_STEPS)),
    maxRunMs: Math.max(10000, Math.min(240000, Number(config.maxRunMs) || MAX_RUN_MS)),
    workingDirectory: typeof config.workingDirectory === 'string' && fs.existsSync(config.workingDirectory) ? config.workingDirectory : os.homedir(),
  };
  // A restart does not inherit a live authority: fail closed and require a fresh owner command.
  let loaded = readJson(leaseFile, null);
  let lease = {
    schema: 'surfcore.local-operator.lease/1', enabled: false, enabledAt: 0, expiresAt: 0,
    minutes: limits.defaultMinutes, enabledBy: '', disabledAt: Date.now(), reason: loaded?.enabled ? 'operator-service-restarted' : (loaded?.reason || 'not-enabled'),
  };
  const saveLease = () => { try { writeJsonAtomic(leaseFile, lease); } catch { } };
  saveLease();
  let conversation = [];
  let busy = false, aborted = false, activeChild = null, activeFetchAbort = null, activeSource = '', timer = null, closed = false;

  function audit(record) {
    try { fs.appendFileSync(auditFile, JSON.stringify({ at: Date.now(), ...record }) + '\n', 'utf8'); } catch { }
  }
  function note(message) { try { log('local-operator: ' + String(message).slice(0, 400)); } catch { } }
  function isActive(now = Date.now()) { return lease.enabled === true && lease.expiresAt > now; }
  function remainingSec(now = Date.now()) { return isActive(now) ? Math.max(0, Math.ceil((lease.expiresAt - now) / 1000)) : 0; }

  function killTree(pid) {
    if (!pid) return;
    try {
      const killer = spawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => { });
      killer.unref?.();
    } catch { }
  }
  function deactivate(reason) {
    const was = lease.enabled === true;
    if (activeChild) { aborted = true; killTree(activeChild.pid); }
    if (activeFetchAbort) { aborted = true; try { activeFetchAbort.abort(); } catch { } activeFetchAbort = null; }
    conversation = [];
    lease = { ...lease, enabled: false, disabledAt: Date.now(), reason };
    saveLease();
    if (was) { note('lease closed reason=' + reason); audit({ type: 'lease-off', reason, source: activeSource || 'system' }); }
  }
  function tick() {
    if (lease.enabled && !isActive()) {
      deactivate('expired');
      if (busy) aborted = true;
    }
  }
  function enable(source, minutesRaw) {
    const requested = minutesRaw === null || minutesRaw === undefined || minutesRaw === '' ? limits.defaultMinutes : Number(minutesRaw);
    if (!Number.isInteger(requested) || requested < 1) return { ok: false, error: '操作模式分钟数要是 1 到 ' + limits.maxMinutes + ' 的整数。' };
    const minutes = Math.min(requested, limits.maxMinutes);
    if (activeChild) { aborted = true; killTree(activeChild.pid); }
    conversation = [];
    const now = Date.now();
    lease = {
      schema: 'surfcore.local-operator.lease/1', enabled: true, enabledAt: now, expiresAt: now + minutes * 60000,
      minutes, requestedMinutes: requested, enabledBy: source, disabledAt: 0, reason: 'owner-enabled',
    };
    saveLease(); audit({ type: 'lease-on', source, minutes, requestedMinutes: requested, expiresAt: lease.expiresAt });
    note(`lease opened by ${source} for ${minutes} minute(s)`);
    return { ok: true };
  }
  function parseControl(text) {
    const raw = String(text ?? '').trim();
    if (!raw) return null;
    const clean = raw.replace(/[。.!！\s]+$/g, '').trim();
    let m = clean.match(/^[/／]op(?:\s+(on|off|status))?(?:\s+(\d{1,4})\s*(?:分钟|min|m)?)?$/i);
    if (m) {
      const action = (m[1] || 'status').toLowerCase();
      if (action === 'on') {
        if (m[2] !== undefined) return { action: 'on', minutes: Number(m[2]) };
        // `/op on 15分钟` has a space before the unit; the compact form above is also accepted.
        const mm = clean.match(/^[/／]op\s+on\s+(\d{1,4})\s*(?:分钟|min|m)$/i);
        return { action: 'on', minutes: mm ? Number(mm[1]) : null };
      }
      return { action };
    }
    m = clean.match(/^(?:薯条[，,\s]*)?(?:请[，,\s]*)?(?:帮我[，,\s]*)?(?:进入|开启|打开|启动)操作模式(?:\s*(\d{1,4})\s*分钟)?$/i);
    if (m) return { action: 'on', minutes: m[1] === undefined ? null : Number(m[1]) };
    m = clean.match(/^(?:薯条[，,\s]*)?(?:请[，,\s]*)?(?:退出|关闭|停止|结束|关掉)操作模式$/i);
    if (m) return { action: 'off' };
    if (/^(?:薯条[，,\s]*)?操作模式(?:状态|情况)$/i.test(clean)) return { action: 'status' };
    return null;
  }
  function controlReply(c, source) {
    if (c.action === 'on') {
      const result = enable(source, c.minutes);
      if (!result.ok) return { handled: true, ok: false, error: result.error };
      const capped = c.minutes !== null && c.minutes !== undefined && c.minutes > limits.maxMinutes ? `（你要求 ${c.minutes} 分钟，已按上限 ${limits.maxMinutes} 分钟）` : '';
      return { handled: true, ok: true, operator: true, replyText: `操作模式已开启，${lease.minutes} 分钟后（${localTime(lease.expiresAt)}）自动退出${capped}。期限内主人 QQ 私聊和 SurfPet 文字聊天都可使用本机 PowerShell 工具，两端共用同一份授权。发送 /op off 或「退出操作模式」可立即收回。` };
    }
    if (c.action === 'off') {
      const was = lease.enabled;
      deactivate('manual-off');
      return { handled: true, ok: true, operator: true, replyText: was ? '操作模式已退出，本机 PowerShell 工具已收回，恢复普通聊天。' : '操作模式本来就没有开启，现在仍是普通聊天。' };
    }
    tick();
    if (isActive()) return { handled: true, ok: true, operator: true, replyText: `操作模式开启中，剩余 ${remainingText(remainingSec())}，将于 ${localTime(lease.expiresAt)} 自动退出。发送 /op off 或「退出操作模式」可立即收回。` };
    return { handled: true, ok: true, operator: true, replyText: `操作模式当前未开启。发送 /op on [分钟数] 或「进入操作模式」开启；默认 ${limits.defaultMinutes} 分钟、最长 ${limits.maxMinutes} 分钟。` };
  }

  function cardText() {
    const card = readJson(personaFile, null);
    return typeof card?.text === 'string' ? card.text.trim() : '';
  }
  function operatorSystem() {
    return [
      cardText(), '',
      '【操作模式：限时的本机工具已经授权给你】',
      `主人刚刚明确开启了操作模式，有效期至 ${localTime(lease.expiresAt)}（北京时间）。当前入口：${activeSource === 'qq' ? 'QQ 私聊' : 'SurfPet 桌宠'}。`,
      '在这个期限内你有两个工具：',
      '① `powershell`：实际执行本机命令完成任务。它是 Windows PowerShell 5.1，以主人当前 Windows 用户身份运行；默认工作目录是 ' + limits.workingDirectory + '。每次命令超时 ' + Math.ceil(limits.commandTimeoutMs / 1000) + ' 秒，输出超过 ' + MAX_OUTPUT_CHARS + ' 字符会截断。',
      '② `qq_send_file`：把本机上一个已存在的普通文件作为真正的 QQ 文件附件发给主人（只发给配置的主人 QQ，不接受其他收件人）。当主人明确要求“把某个文件发到我 QQ”时，先定位/确认好文件，再用这个工具发送；它能发真正的文件附件，不需要也不应该用文字假装文件，或冒险操作主人自己的 QQ 窗口。参数是 path（绝对路径）和可选 reason。',
      '需要工具时，只输出一次工具调用，格式严格如下（不要加代码围栏，不要输出别的说明）：',
      '<tool name="powershell">',
      '{"command":"Get-ChildItem -Force | Select-Object -First 20 Name,Length","reason":"查看目录内容"}',
      '</tool>',
      '或发送文件：',
      '<tool name="qq_send_file">',
      '{"path":"C:\\\\Users\\\\Public\\\\Desktop\\\\某个文件.txt","reason":"主人要求把这个文件发到 QQ"}',
      '</tool>',
      '系统会执行命令并把真实退出码、标准输出、标准错误交回给你。然后你可以继续下一条命令，或直接用自然中文给主人最终答复（不要带工具标签）。一次只请求一条命令。',
      '不要假装已经执行或编造结果；命令失败就检查错误、采用更稳妥的办法，或如实告诉主人哪里没做到。不要重复完全相同的失败命令。',
      `规则：只做主人这次要求的事，尽量少改动；不删除或覆盖重要文件，除非主人明确要求；不确定就先问。不要读取、输出或上传密码、令牌、Cookie、浏览器数据、.credentials.yaml、QQ 配置里的访问令牌等凭据；不要改安全设置或关闭防护。`,
      '用 PowerShell 的完整 cmdlet 名称更可靠；含双引号、中文路径和换行时请生成合法 JSON 字符串。命令不要求确认，但每次真正执行或发送文件都会记入本机 operator-audit.jsonl。',
    ].join('\n');
  }
  function actionFromValue(rawName, value) {
    const name = String(rawName || '').trim().toLowerCase().replace(/[-\s]+/g, '_');
    const reason = typeof value?.reason === 'string' ? value.reason.slice(0, 300) : '';
    if (name === 'powershell') {
      if (typeof value?.command !== 'string' || !value.command.trim()) return { error: 'powershell 工具参数缺少非空字符串 command。' };
      if (value.command.length > MAX_COMMAND_CHARS) return { error: `command 过长（${value.command.length} 字符，最多 ${MAX_COMMAND_CHARS}）。` };
      return { tool: 'powershell', command: value.command, reason };
    }
    if (name === 'qq_send_file') {
      const filePath = typeof value?.path === 'string' ? value.path.trim() : (typeof value?.file_path === 'string' ? value.file_path.trim() : '');
      if (!filePath || filePath.length > 1024 || /[\r\n\0]/.test(filePath)) return { error: 'qq_send_file 工具需要 path（本机文件的绝对路径）。' };
      return { tool: 'qq_send_file', path: filePath, reason };
    }
    return { error: '可用工具只有 powershell 和 qq_send_file，请使用其中一个标签。' };
  }
  function parseAction(raw) {
    // DeepSeek's native DSH tool-call spelling sometimes leaks as plain text when it
    // decides to use its trained tool style instead of our custom tag. Accept both.
    const dsml = raw.replace(/｜/g, '|');
    const invokePattern = /<\|+\s*DSML\s*\|+\s*invoke\b[^>]*>([\s\S]*?)<\/\|+\s*DSML\s*\|+\s*invoke>/gi;
    const invocations = [...dsml.matchAll(invokePattern)];
    if (invocations.length) {
      if (invocations.length > 1) return { error: '一次只能请求一条 PowerShell 命令，请只输出一个工具调用。' };
      const tag = invocations[0][0];
      const nameMatch = tag.match(/^<\|+\s*DSML\s*\|+\s*invoke\b[^>]*\bname\s*=\s*["']([^"']+)["']/i);
      if (!nameMatch) return { error: 'DSML 工具调用缺少 name。' };
      const decode = value => String(value || '')
        .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
        .replace(/&#([0-9]+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
        .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      const params = {};
      const paramPattern = /<\|+\s*DSML\s*\|+\s*parameter\b[^>]*\bname\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/\|+\s*DSML\s*\|+\s*parameter>/gi;
      for (const m of invocations[0][1].matchAll(paramPattern)) params[m[1]] = decode(m[2]).trim();
      return actionFromValue(nameMatch[1], params);
    }
    const match = raw.match(/<tool\s+name\s*=\s*["']?([a-z][a-z0-9_-]*)["']?\s*>([\s\S]*?)<\/tool>/i);
    if (!match) return { tool: '' };
    let body = match[1].trim();
    body = match[2].trim();
    body = body.replace(/^```(?:json|powershell)?\s*\n?/i, '').replace(/\n?```\s*$/, '').trim();
    let value;
    try { value = JSON.parse(body); }
    catch { return { error: '工具参数必须是合法 JSON，包含对应工具的参数（powershell 要 command；qq_send_file 要 path）。' }; }
    return actionFromValue(match[1], value);
  }
  async function callModel(messages) {
    let result;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const control = getBrainControl?.();
      if (!control?.model || typeof control.model.complete !== 'function') throw Error('SurfCore 宿主模型调用通道不可用');
      result = await control.model.complete({ messages, tools: [] });
      if (!result?.error) return result;
      if (['brain.busy', 'brain.started', 'model.rate-limit'].includes(result.error.code) && attempt < 4) {
        await new Promise(resolve => setTimeout(resolve, 700 * (attempt + 1))); continue;
      }
      break;
    }
    throw Error(`模型调用失败：${result?.error?.code || 'unknown'} ${result?.error?.message || ''}`.trim());
  }

  function childEnv() {
    const names = ['SystemRoot', 'WINDIR', 'ComSpec', 'PATH', 'PATHEXT', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'USERNAME', 'COMPUTERNAME', 'OS'];
    const env = {};
    for (const name of names) if (typeof process.env[name] === 'string') env[name] = process.env[name];
    env.ELECTRON_RUN_AS_NODE = undefined;
    return env;
  }
  async function runPowerShell(command, reason, { source, step, deadline }) {
    if (aborted) throw Error('操作已被主人中止');
    const remaining = deadline - Date.now();
    if (remaining <= 500) throw Error('本次操作总时间已用完');
    const timeoutMs = Math.max(1000, Math.min(limits.commandTimeoutMs, remaining));
    const wrapped = [
      "$ErrorActionPreference = 'Continue'",
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      '$OutputEncoding = [System.Text.Encoding]::UTF8',
      "$ProgressPreference = 'SilentlyContinue'",
      '$global:LASTEXITCODE = $null',
      'try {',
      command,
      '} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }',
      'if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { exit $LASTEXITCODE }',
    ].join('\n');
    const encoded = Buffer.from(wrapped, 'utf16le').toString('base64');
    const ps = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const startedAt = Date.now();
    const result = await new Promise(resolve => {
      let settled = false, stdout = '', stderr = '', timedOut = false, wasAborted = false;
      let child;
      try {
        child = spawn(ps, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
          cwd: limits.workingDirectory, env: childEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) { resolve({ exitCode: null, stdout: '', stderr: String(error?.message ?? error), timedOut: false, aborted: false, durationMs: 0 }); return; }
      activeChild = child;
      child.stdout.on('data', chunk => { if (stdout.length < MAX_OUTPUT_CHARS + 4000) stdout += chunk.toString('utf8'); });
      child.stderr.on('data', chunk => { if (stderr.length < MAX_OUTPUT_CHARS + 4000) stderr += chunk.toString('utf8'); });
      const timer = setTimeout(() => { timedOut = true; killTree(child.pid); }, timeoutMs);
      const finish = (code, signal, errorText = '') => {
        if (settled) return; settled = true; clearTimeout(timer);
        if (errorText) stderr += (stderr ? '\n' : '') + errorText;
        wasAborted = aborted;
        if (activeChild === child) activeChild = null;
        resolve({ exitCode: code === null ? null : Number(code), signal: signal || null, stdout: clip(stdout.trimEnd()), stderr: clip(stderr.trimEnd()), timedOut, aborted: wasAborted, durationMs: Date.now() - startedAt });
      };
      child.on('error', error => finish(null, null, String(error?.message ?? error)));
      child.on('close', (code, signal) => finish(code, signal));
    });
    try {
      fs.appendFileSync(auditFile, JSON.stringify({ at: Date.now(), type: 'tool', source, step, reason, command, exitCode: result.exitCode, timedOut: result.timedOut, aborted: result.aborted, durationMs: result.durationMs }) + '\n', 'utf8');
    } catch { }
    note(`tool step=${step} source=${source} chars=${command.length} exit=${result.exitCode} timedOut=${result.timedOut} durationMs=${result.durationMs}`);
    return result;
  }
  async function sendOwnerFile(inputPath, reason, { source, step }) {
    if (aborted) throw Error('操作已被主人中止');
    let file;
    try { file = path.resolve(inputPath); }
    catch { return { ok: false, error: '文件路径无效' }; }
    const lower = file.toLowerCase().replace(/\//g, '\\');
    const name = path.basename(file);
    const blockedName = /^(?:qq-private\.config\.json|host-token|host\.json|operator-lease\.json|operator-audit\.jsonl|operator-config\.json|\.credentials\.yaml)$/i.test(name);
    if (lower.includes('\\.dsh\\') || lower.includes('\\appdata\\') || lower.includes('\\surfcore\\pet\\bridge\\') || blockedName) {
      const error = '为保护凭据，不允许通过 qq_send_file 发送系统隐藏配置、令牌或应用数据。';
      try { fs.appendFileSync(auditFile, JSON.stringify({ at: Date.now(), type: 'file-send', source, step, reason, path: file, ok: false, blocked: 'sensitive-path', durationMs: 0 }) + '\n', 'utf8'); } catch { }
      return { ok: false, error };
    }
    let stat;
    try { stat = fs.statSync(file); } catch { return { ok: false, error: `文件不存在：${file}` }; }
    if (!stat.isFile()) return { ok: false, error: `不是普通文件：${file}` };
    const maxBytes = Math.min(50 * 1024 * 1024, Math.max(1024, Number(config.maxUploadBytes) || 25 * 1024 * 1024));
    if (stat.size > maxBytes) return { ok: false, error: `文件太大（${stat.size} 字节，上限 ${maxBytes} 字节）` };
    const qq = readJson(qqConfigFile, null);
    if (!qq || !/^http:\/\/127\.0\.0\.1:\d+$/.test(String(qq.httpUrl || '').replace(/\/+$/, '')) || typeof qq.accessToken !== 'string' || !/^\d{5,15}$/.test(String(qq.ownerQQ || ''))) {
      return { ok: false, error: '本机 QQ 发送配置不可用' };
    }
    const controller = new AbortController(); activeFetchAbort = controller;
    let timedOut = false; const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 65000);
    const started = Date.now();
    let result;
    try {
      const response = await fetch(String(qq.httpUrl).replace(/\/+$/, '') + '/upload_private_file', {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + qq.accessToken },
        body: JSON.stringify({ user_id: Number(qq.ownerQQ), file, name }), signal: controller.signal,
      });
      const data = await response.json().catch(() => null);
      const ok = response.ok && data?.status === 'ok' && data?.retcode === 0;
      result = {
        ok, name, size: stat.size, durationMs: Date.now() - started, status: response.status, retcode: data?.retcode ?? null,
        fileId: data?.data?.file_id ? String(data.data.file_id) : '',
        ...(ok ? {} : { error: String(data?.wording || data?.message || `QQ 文件发送返回 HTTP ${response.status}`).slice(0, 240) }),
      };
    } catch (error) {
      result = { ok: false, name, size: stat.size, durationMs: Date.now() - started, error: timedOut ? '发送超时，结果未知' : (aborted ? '操作已被主人中止' : '本机 QQ 文件上传请求异常') };
    } finally { clearTimeout(timeout); if (activeFetchAbort === controller) activeFetchAbort = null; }
    try { fs.appendFileSync(auditFile, JSON.stringify({ at: Date.now(), type: 'file-send', source, step, reason, path: file, name, size: stat.size, ok: result.ok, durationMs: result.durationMs, fileId: result.fileId || '', error: result.error || '' }) + '\n', 'utf8'); } catch { }
    note(`file-send step=${step} source=${source} name=${name} size=${stat.size} ok=${result.ok} durationMs=${result.durationMs}`);
    return result;
  }
  function observation(result) {
    return [
      '【PowerShell 工具的真实执行结果】',
      `exitCode: ${result.exitCode === null ? '(无)' : result.exitCode}`,
      `timedOut: ${result.timedOut === true}${result.aborted ? ' | aborted: true' : ''}`,
      `durationMs: ${result.durationMs}`,
      '--- stdout ---', result.stdout || '(空)',
      '--- stderr ---', result.stderr || '(空)',
      '--- end ---',
      result.timedOut ? '命令因超时被终止，结果可能不完整；不要假装完成。' : (result.aborted ? '命令已被主人中止。' : '请根据真实结果继续：需要下一步就再输出一个 powershell 工具标签，否则用自然中文给最终答复。'),
    ].join('\n');
  }

  async function runAgent(text, source) {
    if (busy) return { handled: true, ok: false, error: '操作模式正在执行上一条任务，请稍等；发送 /op off 可立即停止。' };
    if (!isActive()) return { handled: false };
    if (!['qq', 'pet'].includes(source)) return { handled: false };
    busy = true; aborted = false; activeSource = source;
    const startedAt = Date.now(), deadline = startedAt + limits.maxRunMs;
    let working = [{ role: 'system', content: operatorSystem() }, ...conversation, { role: 'user', content: text }];
    let toolSteps = 0;
    try {
      while (true) {
        tick();
        if (!isActive()) throw Error('操作模式已到期或被关闭，本次任务中止');
        if (Date.now() >= deadline) throw Error('本次操作的总时间已用完（' + Math.round(limits.maxRunMs / 1000) + ' 秒）');
        const result = await callModel(working);
        const raw = String(result?.text ?? '').trim();
        if (!raw) throw Error('操作模型没有返回内容');
        if (aborted || !isActive()) throw Error('操作已被主人中止或授权已到期');
        const action = parseAction(raw);
        if (action.error) {
          toolSteps += 1;
          if (toolSteps > limits.maxSteps) throw Error('工具调用次数达到上限');
          working.push({ role: 'assistant', content: raw }, { role: 'user', content: `【工具调用格式错误】${action.error}\n请重新只输出一个合法的 <tool name="powershell"> 或 <tool name="qq_send_file"> JSON，或直接自然中文回复。` });
          continue;
        }
        if (!action.tool) {
          conversation = working.slice(1).concat([{ role: 'assistant', content: raw }]);
          if (conversation.length > CONVERSATION_LIMIT) conversation = conversation.slice(-CONVERSATION_LIMIT);
          note(`task done source=${source} steps=${toolSteps} durationMs=${Date.now() - startedAt}`);
          return { handled: true, ok: true, operator: true, replyText: raw, toolSteps, durationMs: Date.now() - startedAt };
        }
        toolSteps += 1;
        if (toolSteps > limits.maxSteps) throw Error(`一次任务最多调用 ${limits.maxSteps} 次工具，已达到上限`);
        working.push({ role: 'assistant', content: raw });
        if (action.tool === 'qq_send_file') {
          const sent = await sendOwnerFile(action.path, action.reason || '', { source, step: toolSteps });
          if (aborted) throw Error('操作已被主人中止');
          working.push({ role: 'user', content: sent.ok
            ? `【qq_send_file 的真实回执】\n真正的 QQ 文件附件已经发送给主人。\n文件名：${sent.name}\n大小：${sent.size} 字节\nQQ 服务返回 file_id：${sent.fileId || '(未返回)'}\n耗时：${sent.durationMs}ms\n请简短告诉主人文件已发送，不要声称做过没有发生的步骤。`
            : `【qq_send_file 发送失败】\n${sent.error}\n可以检查路径后重试，或如实告诉主人失败原因；不要假装成功。` });
        } else {
          const commandResult = await runPowerShell(action.command, action.reason || '', { source, step: toolSteps, deadline });
          if (commandResult.aborted || aborted) throw Error('操作已被主人中止');
          working.push({ role: 'user', content: observation(commandResult) });
        }
      }
    } catch (error) {
      const message = String(error?.message ?? error).slice(0, 400);
      note(`task failed source=${source}: ${message}`);
      return { handled: true, ok: false, operator: true, error: message, toolSteps, durationMs: Date.now() - startedAt };
    } finally {
      busy = false; activeChild = null; aborted = false; activeSource = '';
    }
  }

  async function handle(input, options = {}) {
    const text = String(input ?? '').trim();
    if (!text) return { handled: false };
    tick();
    const source = options.source === 'pet' || options.source === 'qq' ? options.source : '';
    const c = parseControl(text);
    if (c) return controlReply(c, source || 'unknown');
    if (!isActive()) return { handled: false };
    if (!source) return { handled: true, ok: false, operator: true, error: '操作模式只接受 QQ 私聊或 SurfPet 桌宠文字入口' };
    return runAgent(text, source);
  }
  function status() {
    tick();
    return {
      enabled: isActive(), remainingSec: remainingSec(), expiresAt: isActive() ? lease.expiresAt : 0,
      minutes: lease.minutes, enabledBy: lease.enabledBy || '', reason: lease.reason || '', busy,
      source: activeSource || '', limits: { ...limits }, leaseFile, auditFile,
    };
  }
  function start() {
    if (timer || closed) return;
    timer = setInterval(tick, 1000); timer.unref?.();
  }
  function close() {
    if (closed) return;
    closed = true; if (timer) clearInterval(timer); timer = null;
    if (lease.enabled || busy) deactivate('operator-service-closed');
  }
  return { handle, status, start, close, parseControl };
}
