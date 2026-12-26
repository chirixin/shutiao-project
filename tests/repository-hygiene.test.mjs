import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
function walk(dir, skip = new Set()) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skip.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walk(full, skip)); else out.push(full);
  }
  return out;
}

test('public repository contains source/docs only, no runtime binaries or private data files', () => {
  const files = walk(repo, new Set(['.git', 'node_modules']));
  assert.ok(files.length > 20);
  const forbiddenExt = new Set(['.exe', '.dll', '.so', '.dylib', '.pak', '.wav', '.mp3', '.flac', '.ogg', '.silk', '.ckpt', '.pth', '.safetensors', '.onnx', '.7z', '.zip']);
  for (const file of files) assert.equal(forbiddenExt.has(path.extname(file).toLowerCase()), false, `binary artifact must not be committed: ${path.relative(repo, file)}`);
  const maxBytes = 2 * 1024 * 1024;
  for (const file of files) assert.ok(fs.statSync(file).size < maxBytes, `unexpectedly large file in source repo: ${path.relative(repo, file)}`);

  const forbiddenNames = new Set(['qq-private.config.json', 'voice-tts.config.json', 'shutiao-deploy.json', 'host.json', 'host-token', 'history.json', 'conversation.json', 'voice-memory.jsonl', 'operator-lease.json', 'operator-audit.jsonl']);
  for (const file of files) assert.equal(forbiddenNames.has(path.basename(file)), false, `private/runtime file must not be committed: ${path.relative(repo, file)}`);
  assert.equal(files.some(f => /(?:^|[\\/])(?:user-data|state|node_modules|runtime|packs|models?|skins?|live2d)(?:[\\/]|$)/i.test(path.relative(repo, f))), false);
});

test('published text has no machine-specific absolute paths or real QQ example values', () => {
  const files = walk(repo, new Set(['.git', 'node_modules', 'tests'])).filter(f => /\.(?:md|mjs|js|json|ps1|vbs|yml|yaml|txt)$/i.test(f));
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    // No personal Windows user profile path or drive-letter absolute developer path in public docs/source.
    assert.doesNotMatch(text, /C:\\Users\\[0-9]+(?:\\|$)/i, `numeric user profile path in ${path.relative(repo, file)}`);
    assert.doesNotMatch(text, /\b[A-Z]:\\(?:Users|SnowLuma|GPT-SoVITS|deepseek harness)\\[^<]/i, `machine-specific absolute path in ${path.relative(repo, file)}`);
  }
  // Examples use placeholders, never real-looking 9-11 digit QQ numbers.
  for (const file of files.filter(f => /\.(?:md|json|mjs|ps1)$/i.test(f))) {
    const text = fs.readFileSync(file, 'utf8');
    const qqFields = [...text.matchAll(/"(?:ownerQQ|botQQ)"\s*:\s*"([^"]*)"/g)].map(m => m[1]);
    for (const value of qqFields) assert.ok(value.startsWith('<') || value === '', `QQ example must be a placeholder: ${value}`);
  }
});

test('license and pet-model notice are explicit and BanG Dream! assets are excluded', () => {
  const readme = fs.readFileSync(path.join(repo, 'README.md'), 'utf8');
  assert.match(readme, /SurfCore 为核心|以 SurfCore 为核心/);
  assert.match(readme, /BanG Dream!/);
  const notice = fs.readFileSync(path.join(repo, 'NOTICE_PET_MODELS.md'), 'utf8');
  assert.match(notice, /BanG Dream!/);
  assert.match(notice, /不包含|不做展示/);
  assert.ok(fs.existsSync(path.join(repo, 'LICENSE')));
  assert.match(fs.readFileSync(path.join(repo, 'third_party/surfcore/LICENSE'), 'utf8'), /非商业使用许可证/);
  assert.ok(fs.existsSync(path.join(repo, 'THIRD_PARTY_NOTICES.md')));
});

test('QQ extension manifests are self-consistent and thin shell has no independent brain/history/TTS path', () => {
  const dir = path.join(repo, 'extensions/qq-private');
  const pack = JSON.parse(fs.readFileSync(path.join(dir, 'pack.json'), 'utf8'));
  const caps = JSON.parse(fs.readFileSync(path.join(dir, 'capabilities.json'), 'utf8'));
  assert.equal(pack.publisher, caps.identity.publisher);
  assert.equal(pack.name, caps.identity.name);
  assert.equal(pack.version, caps.identity.version);
  assert.equal(pack.entry, 'adapter/index.mjs');
  assert.ok(fs.existsSync(path.join(dir, pack.entry)));
  const source = fs.readFileSync(path.join(dir, 'module/index.mjs'), 'utf8');
  assert.match(source, /\/companion\/chat/);
  assert.doesNotMatch(source, /createVoiceService|recallMemories|legacyRespondTo|KERNEL_STATE_FILE|complete\(/);
});

test('CI workflow is present for the supported Node version', () => {
  const wf = fs.readFileSync(path.join(repo, '.github/workflows/test.yml'), 'utf8');
  assert.match(wf, /node-version:\s*\[22\b/);
  assert.match(wf, /npm test/);
});
