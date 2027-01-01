#!/usr/bin/env node
/**
 * cat-emoji (PurrMeme) 声明式安装器
 * 零外部依赖 Node.js 18+ ESM，支持 Windows / macOS / Linux。
 *
 * 支持模式：
 * - --target plugin（默认）：安装/更新插件目录，生成 .install-manifest.json（SHA-256 清单）
 * - --target rules：幂等写入/更新或剥离 AGENTS.md 中的 cat-emoji 规则标记区
 *
 * 常用选项：
 * - --dry-run        仅预览操作，绝不落盘
 * - --check          校验已安装内容（SHA-256 或规则标记区）
 * - --uninstall      安全卸载（plugin 模式仅移除未修改的原版文件；rules 模式仅剥离标记区）
 * - --home <dir>     覆写用户主目录（默认 os.homedir()）
 * - --dest <dir>     覆写插件安装目录
 * - --repo <dir>     覆写目标 mcp_config.json 中的 --default-repo=<posixPath>
 * - --rules-file <p> 覆写规则文件路径
 * - --source <dir>   覆写源仓库目录（默认本脚本上一级目录）
 * - --allow-override 规则模式下忽略 AGENTS.override.md 冲突提醒
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MANIFEST_FILENAME = '.install-manifest.json';
export const RULES_START_MARKER = '<!-- CAT_EMOJI_PLUGIN_START -->';
export const RULES_END_MARKER = '<!-- CAT_EMOJI_PLUGIN_END -->';
const DYNAMIC_RULES_START_MARKER = '<!-- CAT_EMOJI_DYNAMIC_START -->';
const DYNAMIC_RULES_END_MARKER = '<!-- CAT_EMOJI_DYNAMIC_END -->';

const EXCLUDED_DIRS = new Set(['.git', 'node_modules', '.data', 'test']);
const EXCLUDED_FILE_PATTERNS = [/\.tmp$/i, /\.bak\./i, /\.corrupt\./i];
const BACKUP_TARGETS = ['mcp_config.json', 'rules/AGENTS.md'];
export const REQUIRED_DIST_FILES = ['dist/server.mjs', 'dist/inline.html', 'dist/panel.html'];
const RUNTIME_ROOT_FILES = new Set(['plugin.json', 'mcp_config.json']);
const RUNTIME_FIXED_FILES = new Set([...REQUIRED_DIST_FILES, 'rules/AGENTS.md']);
const RUNTIME_PREFIX_DIRS = ['assets/', 'skills/'];

const DEFAULT_RULES_BODY = [
  '## cat-emoji (PurrMeme) 猫猫表情包规则',
  '',
  '- 仅在支持 MCP App 卡片且已挂载 `send_emoji` 工具的桌面端环境启用；纯终端或未挂载环境静默失效。',
  '- 使用 `/emoji` 打开表情面板；需要发图时直接调用 `send_emoji`（每轮最多 1 张，优先传简短中文情绪词 `query` 或已知 `id`）。',
  '- 严禁使用读图工具读取本地表情包图片；发图前结合上下文语义判断，避免误触发。',
  '- 收到用户的 `[表情: ...]` 时，可回敬 1 张呼应或反差表情并配合简短回复。',
].join('\n');

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SOURCE_DIR = path.resolve(SCRIPT_DIR, '..');

/**
 * 将路径分隔符统一转换为 POSIX 正斜杠。
 * @param {string} p
 * @returns {string}
 */
export function toPosixPath(p) {
  return String(p).replace(/\\/g, '/');
}

/**
 * 计算 Buffer 的 SHA-256 十六进制摘要。
 * @param {Buffer|string} input
 * @returns {string}
 */
export function sha256Buffer(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/**
 * 格式化本地时间戳为 YYYYMMDD-HHMMSS。
 * @param {Date} [now]
 * @returns {string}
 */
export function formatTimestamp(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');
}

/**
 * 生成不与现有文件冲突的备份路径：`<file>.bak.YYYYMMDD-HHMMSS[-N]`。
 * @param {string} filePath
 * @param {Date} [now]
 * @returns {string}
 */
export function getBackupPath(filePath, now = new Date()) {
  const base = `${filePath}.bak.${formatTimestamp(now)}`;
  if (!fs.existsSync(base)) return base;
  let seq = 1;
  while (fs.existsSync(`${base}-${seq}`)) {
    seq += 1;
  }
  return `${base}-${seq}`;
}

/**
 * 规范化路径用于同一性比较（尽力使用 realpathSync，Windows 下忽略大小写）。
 * @param {string} targetPath
 * @returns {string}
 */
function normalizeForCompare(targetPath) {
  let resolved = path.resolve(targetPath);
  if (fs.existsSync(resolved)) {
    try {
      resolved = fs.realpathSync.native
        ? fs.realpathSync.native(resolved)
        : fs.realpathSync(resolved);
    } catch {
      // 无法 realpath 时回退到 path.resolve 结果
    }
  }
  const parsed = path.parse(resolved);
  if (resolved !== parsed.root) {
    resolved = resolved.replace(/[\\/]+$/, '');
  }
  return process.platform === 'win32' || process.platform === 'darwin'
    ? resolved.toLowerCase()
    : resolved;
}

/**
 * 判断两个路径是否指向同一位置。
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function isSamePath(a, b) {
  return normalizeForCompare(a) === normalizeForCompare(b);
}

function stripOuterQuotes(value) {
  let raw = String(value ?? '').trim();
  while (
    (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) ||
    (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2)
  ) {
    raw = raw.slice(1, -1).trim();
  }
  return raw;
}

export function expandTilde(inputPath, homeDir = os.homedir()) {
  const cleaned = stripOuterQuotes(inputPath);
  if (!cleaned) return '';
  if (cleaned === '~') return homeDir;
  if (cleaned.startsWith('~/') || cleaned.startsWith('~\\')) {
    return path.join(homeDir, cleaned.slice(2));
  }
  return cleaned;
}

/**
 * 规范化 `--repo` 参数为 POSIX 路径（兼容 Windows 盘符路径、~/ 与 POSIX 路径）。
 * @param {string} repoDir
 * @param {string} [homeDir]
 * @returns {string}
 */
export function normalizeRepoArg(repoDir, homeDir = os.homedir()) {
  const trimmed = expandTilde(repoDir, homeDir);
  if (!trimmed) {
    throw new Error('--repo 参数不能为空');
  }
  const isWinAbs = /^[A-Za-z]:[\\/]/.test(trimmed);
  const isPosixAbs = trimmed.startsWith('/');
  const base = isWinAbs || isPosixAbs ? trimmed : path.resolve(trimmed);
  let posix = toPosixPath(base);
  if (posix.length > 1 && !/^[A-Za-z]:\/$/.test(posix)) {
    posix = posix.replace(/\/+$/, '');
  }
  return posix;
}

/**
 * 对 rules/AGENTS.md 的运行期动态同步区块做归一化，确保启动同步后 --check / --uninstall 仍能精准识别静态规则变更。
 * @param {Buffer|string} input
 * @returns {string}
 */
export function normalizeDynamicRulesContent(input) {
  const text = Buffer.isBuffer(input) ? input.toString('utf8') : String(input ?? '');
  const normalized = text.replace(/\r\n/g, '\n');
  const startIdx = normalized.indexOf(DYNAMIC_RULES_START_MARKER);
  const endIdx = normalized.indexOf(DYNAMIC_RULES_END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return normalized;
  }
  return `${normalized.slice(0, startIdx + DYNAMIC_RULES_START_MARKER.length)}\n<DYNAMIC>\n${normalized.slice(endIdx)}`;
}

function hashInstalledFile(rel, buf) {
  if (rel === 'rules/AGENTS.md') {
    return sha256Buffer(Buffer.from(normalizeDynamicRulesContent(buf), 'utf8'));
  }
  return sha256Buffer(buf);
}

/**
 * 返回 CLI 帮助文本。
 * @returns {string}
 */
export function formatHelp() {
  return [
    '用法：node scripts/install.mjs [选项]',
    '',
    '选项：',
    '  --target <plugin|rules>  安装目标（默认：plugin）',
    '  --dry-run                仅预览变更，不写入或删除任何文件',
    '  --check                  校验已安装内容的 SHA-256 或规则标记区',
    '  --uninstall              安全卸载（保留用户修改过的插件文件，仅剥离规则标记区）',
    '  --home <dir>             指定用户主目录（默认：os.homedir()）',
    '  --dest <dir>             指定插件安装目录',
    '  --repo <dir>             覆写目标 mcp_config.json 中的 --default-repo=<path>',
    '  --rules-file <path>      指定规则文件路径',
    '  --source <dir>           指定源仓库目录（默认：脚本上一级目录）',
    '  --allow-override         规则模式下忽略 AGENTS.override.md 冲突提醒',
    '  -h, --help               显示帮助信息',
  ].join('\n');
}

/**
 * 解析命令行参数。
 * @param {string[]} argv
 * @returns {object}
 */
export function parseArgs(argv = []) {
  const raw = {
    target: 'plugin',
    dryRun: false,
    check: false,
    uninstall: false,
    home: os.homedir(),
    dest: null,
    repo: null,
    rulesFile: null,
    source: DEFAULT_SOURCE_DIR,
    allowOverride: false,
    help: false,
  };

  const readValue = (args, index, flag) => {
    const next = args[index + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`参数 ${flag} 缺少值`);
    }
    return next;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '-h' || token === '--help') {
      raw.help = true;
      continue;
    }
    if (token === '--dry-run') {
      raw.dryRun = true;
      continue;
    }
    if (token === '--check') {
      raw.check = true;
      continue;
    }
    if (token === '--uninstall') {
      raw.uninstall = true;
      continue;
    }
    if (token === '--allow-override') {
      raw.allowOverride = true;
      continue;
    }

    const eqIdx = token.indexOf('=');
    const flag = eqIdx >= 0 ? token.slice(0, eqIdx) : token;
    const inlineVal = eqIdx >= 0 ? token.slice(eqIdx + 1) : null;
    const takeVal = () => {
      if (inlineVal !== null) return inlineVal;
      const v = readValue(argv, i, flag);
      i += 1;
      return v;
    };

    switch (flag) {
      case '--target':
        raw.target = takeVal();
        break;
      case '--home':
        raw.home = takeVal();
        break;
      case '--dest':
        raw.dest = takeVal();
        break;
      case '--repo':
        raw.repo = takeVal();
        break;
      case '--rules-file':
        raw.rulesFile = takeVal();
        break;
      case '--source':
        raw.source = takeVal();
        break;
      default:
        throw new Error(`未知参数：${token}`);
    }
  }

  raw.home = path.resolve(expandTilde(raw.home, os.homedir()) || os.homedir());
  if (!raw.help) {
    if (raw.target !== 'plugin' && raw.target !== 'rules') {
      throw new Error(`无效的 --target 值：${raw.target}（仅支持 plugin 或 rules）`);
    }
    if (raw.check && raw.uninstall) {
      throw new Error('--check 与 --uninstall 不能同时使用');
    }
    if (raw.repo !== null) {
      raw.repo = normalizeRepoArg(raw.repo, raw.home);
    }
  }

  raw.source = path.resolve(expandTilde(raw.source, raw.home));
  raw.dest = raw.dest
    ? path.resolve(expandTilde(raw.dest, raw.home))
    : path.join(raw.home, '.gemini', 'config', 'plugins', 'cat-emoji');
  raw.rulesFile = raw.rulesFile
    ? path.resolve(expandTilde(raw.rulesFile, raw.home))
    : path.join(raw.home, '.gemini', 'config', 'AGENTS.md');

  return raw;
}

/**
 * 判断文件是否应被排除在安装包之外。
 * @param {string} filename
 * @returns {boolean}
 */
function isExcludedFile(filename) {
  if (filename === MANIFEST_FILENAME) return true;
  return EXCLUDED_FILE_PATTERNS.some((pattern) => pattern.test(filename));
}

function isIncludedRuntimeFile(relPosix) {
  if (RUNTIME_ROOT_FILES.has(relPosix) || RUNTIME_FIXED_FILES.has(relPosix)) return true;
  return RUNTIME_PREFIX_DIRS.some((prefix) => relPosix.startsWith(prefix));
}

/**
 * 递归收集源仓库待安装的运行时必需文件（白名单模式，返回排序后的相对 POSIX 路径列表）。
 * @param {string} sourceDir
 * @returns {string[]}
 */
export function collectSourceFiles(sourceDir) {
  if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
    throw new Error(`源目录不存在或不是目录：${sourceDir}`);
  }

  const results = [];
  const walk = (currentDir, relPrefix) => {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const name = entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (EXCLUDED_DIRS.has(name)) continue;
        walk(path.join(currentDir, name), relPrefix ? `${relPrefix}/${name}` : name);
        continue;
      }
      if (!entry.isFile()) continue;
      if (isExcludedFile(name)) continue;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (isIncludedRuntimeFile(rel)) {
        results.push(rel);
      }
    }
  };

  walk(sourceDir, '');
  results.sort();
  return results;
}

/**
 * 在 mcp_config.json 内容中安全替换 --default-repo=<old> 为新路径。
 * @param {string} content
 * @param {string} newRepoPosix
 * @returns {{ content: string, replaced: boolean, previousValues: string[] }}
 */
function rewriteMcpConfigRepo(content, newRepoPosix) {
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (err) {
    throw new Error(`mcp_config.json 解析失败：${err.message}`);
  }

  const previousValues = [];
  let replaced = false;
  const servers = parsed && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : null;
  if (servers) {
    for (const serverCfg of Object.values(servers)) {
      if (!serverCfg || !Array.isArray(serverCfg.args)) continue;
      serverCfg.args = serverCfg.args.map((arg) => {
        if (typeof arg === 'string' && arg.startsWith('--default-repo=')) {
          previousValues.push(arg.slice('--default-repo='.length));
          replaced = true;
          return `--default-repo=${newRepoPosix}`;
        }
        return arg;
      });
    }
  }

  if (!replaced) {
    throw new Error('mcp_config.json 中未找到可替换的 --default-repo= 参数');
  }

  return {
    content: `${JSON.stringify(parsed, null, 2)}\n`,
    replaced,
    previousValues,
  };
}

/**
 * 读取 mcp_config.json 中所有 --default-repo= 值。
 * @param {string} content
 * @returns {{ parsed: object, repoValues: string[] }}
 */
function parseMcpConfig(content) {
  const parsed = JSON.parse(content);
  const repoValues = [];
  const servers = parsed && typeof parsed.mcpServers === 'object' ? parsed.mcpServers : null;
  if (servers) {
    for (const serverCfg of Object.values(servers)) {
      if (!serverCfg || !Array.isArray(serverCfg.args)) continue;
      for (const arg of serverCfg.args) {
        if (typeof arg === 'string' && arg.startsWith('--default-repo=')) {
          repoValues.push(arg.slice('--default-repo='.length));
        }
      }
    }
  }
  return { parsed, repoValues };
}

/**
 * 将 mcp_config.json 中的 --default-repo= 归一化为占位符以比较除仓库路径外的结构是否一致。
 * @param {object} parsed
 * @returns {string}
 */
function normalizeMcpConfigStructure(parsed) {
  const clone = JSON.parse(JSON.stringify(parsed));
  const servers = clone && typeof clone.mcpServers === 'object' ? clone.mcpServers : null;
  if (servers) {
    for (const serverCfg of Object.values(servers)) {
      if (!serverCfg || !Array.isArray(serverCfg.args)) continue;
      serverCfg.args = serverCfg.args.map((arg) =>
        typeof arg === 'string' && arg.startsWith('--default-repo=')
          ? '--default-repo=<REPO>'
          : arg
      );
    }
  }
  return JSON.stringify(clone);
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback
    }
  }
}

/**
 * 原子写入文件内容（先写 .tmp 再 rename，兼容 Windows EPERM/EBUSY 重试）。
 * @param {string} filePath
 * @param {Buffer|string} data
 */
function writeFileAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 6)}.tmp`;
  fs.writeFileSync(tmpPath, data);
  let renamed = false;
  try {
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        fs.renameSync(tmpPath, filePath);
        renamed = true;
        return;
      } catch (err) {
        lastErr = err;
        if ((err?.code === 'EPERM' || err?.code === 'EBUSY') && attempt < 3) {
          sleepSync(50 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  } finally {
    if (!renamed) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {
        // 忽略清理失败
      }
    }
  }
}

/**
 * 读取并校验安装清单文件。
 * @param {string} manifestPath
 * @returns {{ manifest: object|null, error: string|null }}
 */
function readManifest(manifestPath) {
  if (!fs.existsSync(manifestPath)) {
    return { manifest: null, error: `未找到安装清单：${manifestPath}` };
  }
  try {
    const data = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!data || typeof data !== 'object' || !data.files || typeof data.files !== 'object' || Array.isArray(data.files)) {
      return { manifest: null, error: `安装清单格式无效：${manifestPath}` };
    }
    return { manifest: data, error: null };
  } catch (err) {
    return { manifest: null, error: `安装清单解析失败（${manifestPath}）：${err.message}` };
  }
}

export function isRelativeInside(rel) {
  return (
    rel !== '' &&
    rel !== '..' &&
    !rel.startsWith(`..${path.sep}`) &&
    !rel.startsWith('../') &&
    !path.isAbsolute(rel)
  );
}

/**
 * 将相对 POSIX 路径安全解析到根目录下，防止路径穿越。
 * @param {string} rootDir
 * @param {string} relPosix
 * @returns {string}
 */
function resolveUnderRoot(rootDir, relPosix) {
  const resolvedRoot = path.resolve(rootDir);
  const fullPath = path.resolve(resolvedRoot, ...relPosix.split('/'));
  const rel = path.relative(resolvedRoot, fullPath);
  if (!isRelativeInside(rel)) {
    throw new Error(`检测到非法相对路径：${relPosix}`);
  }
  return fullPath;
}

/**
 * 递归清理空目录（严格限制在 rootDir 及其子目录内）。
 * @param {Iterable<string>} startDirs
 * @param {string} rootDir
 * @param {boolean} dryRun
 * @param {{ includeRoot?: boolean }} [options]
 * @returns {string[]}
 */
function cleanupEmptyDirs(startDirs, rootDir, dryRun, { includeRoot = true } = {}) {
  const rootNorm = normalizeForCompare(rootDir);
  const removedDirs = [];
  const removedSet = new Set();

  // 收集受影响目录及其位于 rootDir 内的全部祖先目录
  const candidateMap = new Map();
  const addAncestors = (dirPath) => {
    let current = path.resolve(dirPath);
    while (true) {
      const currentNorm = normalizeForCompare(current);
      const rel = path.relative(rootDir, current);
      const isInsideOrRoot = currentNorm === rootNorm || isRelativeInside(rel);
      if (!isInsideOrRoot) break;
      if ((includeRoot || currentNorm !== rootNorm) && !candidateMap.has(currentNorm)) {
        candidateMap.set(currentNorm, current);
      }
      if (currentNorm === rootNorm) break;
      current = path.dirname(current);
    }
  };

  for (const dir of startDirs) {
    addAncestors(dir);
  }
  if (includeRoot) {
    addAncestors(rootDir);
  }

  // 严格自底向上（按规范化路径长度降序，子目录一定排在父目录之前）
  const ordered = Array.from(candidateMap.entries()).sort((a, b) => b[1].length - a[1].length);
  for (const [norm, dir] of ordered) {
    if (removedSet.has(norm)) continue;
    if (!fs.existsSync(dir)) continue;
    if (fs.readdirSync(dir).length > 0) continue;
    if (!dryRun) {
      fs.rmdirSync(dir);
    }
    removedSet.add(norm);
    removedDirs.push(dir);
  }

  return removedDirs;
}

/**
 * 创建备份文件（非 dryRun 时落盘）。
 * @param {string} filePath
 * @param {boolean} dryRun
 * @returns {string|null}
 */
function createBackupIfExists(filePath, dryRun) {
  if (!fs.existsSync(filePath)) return null;
  const backupPath = getBackupPath(filePath);
  if (!dryRun) {
    fs.copyFileSync(filePath, backupPath);
  }
  return backupPath;
}

export function getPluginBackupDir(destDir) {
  const parentDir = path.dirname(path.resolve(destDir));
  const baseRoot =
    path.basename(parentDir).toLowerCase() === 'plugins'
      ? path.dirname(parentDir)
      : parentDir;
  return path.join(baseRoot, '.cat-emoji-backups');
}

function getPluginBackupPath(destDir, rel, now = new Date()) {
  const backupDir = getPluginBackupDir(destDir);
  const flatName = rel.replace(/[\\/]+/g, '__');
  const base = path.join(backupDir, `${flatName}.bak.${formatTimestamp(now)}`);
  if (!fs.existsSync(base)) return base;
  let seq = 1;
  while (fs.existsSync(`${base}-${seq}`)) {
    seq += 1;
  }
  return `${base}-${seq}`;
}

function createPluginBackupIfExists(destDir, rel, dryRun) {
  const targetPath = resolveUnderRoot(destDir, rel);
  if (!fs.existsSync(targetPath)) return null;
  const backupPath = getPluginBackupPath(destDir, rel);
  if (!dryRun) {
    fs.mkdirSync(path.dirname(backupPath), { recursive: true });
    fs.copyFileSync(targetPath, backupPath);
  }
  return backupPath;
}

/**
 * 执行 plugin 模式安装/更新。
 */
function installPlugin(opts, logger) {
  if (isSamePath(opts.source, opts.dest)) {
    throw new Error(
      `源目录与目标目录相同（${opts.dest}），已拒绝自我覆盖以防损坏仓库。若你已直接将仓库克隆到插件目录，请就地运行 npm install && npm run build 并在面板「设置」或 mcp_config.json 中配置图库路径即可。`
    );
  }

  const missingDist = REQUIRED_DIST_FILES.filter(
    (rel) => !fs.existsSync(path.join(opts.source, ...rel.split('/')))
  );
  if (missingDist.length > 0) {
    throw new Error(
      `源目录缺少构建产物（${missingDist.join(', ')}）。请先在源仓库执行 npm install && npm run build 后再安装。`
    );
  }

  const sourceFiles = collectSourceFiles(opts.source);
  if (sourceFiles.length === 0) {
    throw new Error(`源目录中没有可安装的文件：${opts.source}`);
  }

  const fileEntries = [];
  let repoOverride = null;

  for (const rel of sourceFiles) {
    const srcPath = path.join(opts.source, ...rel.split('/'));
    let buf = fs.readFileSync(srcPath);

    if (rel === 'mcp_config.json' && opts.repo !== null) {
      const rewritten = rewriteMcpConfigRepo(buf.toString('utf8'), opts.repo);
      buf = Buffer.from(rewritten.content, 'utf8');
      repoOverride = {
        newRepo: opts.repo,
        previousValues: rewritten.previousValues,
      };
    }

    fileEntries.push({
      rel,
      destPath: resolveUnderRoot(opts.dest, rel),
      buf,
      sha256: hashInstalledFile(rel, buf),
    });
  }

  const plannedBackups = [];
  for (const rel of BACKUP_TARGETS) {
    const targetPath = resolveUnderRoot(opts.dest, rel);
    if (fs.existsSync(targetPath)) {
      plannedBackups.push({ targetPath, backupPath: getPluginBackupPath(opts.dest, rel) });
    }
  }

  const manifestPath = path.join(opts.dest, MANIFEST_FILENAME);
  const prevManifestRes = readManifest(manifestPath);
  const newFileSet = new Set(fileEntries.map((f) => f.rel));
  const removedObsolete = [];
  const keptObsolete = [];
  const obsoleteToUnlink = [];
  const touchedObsoleteDirs = new Set();

  if (prevManifestRes.manifest) {
    for (const [oldRel, expectedSha] of Object.entries(prevManifestRes.manifest.files)) {
      if (newFileSet.has(oldRel)) continue;
      let oldPath;
      try {
        oldPath = resolveUnderRoot(opts.dest, oldRel);
      } catch {
        keptObsolete.push({ rel: oldRel, reason: '旧清单路径非法，已跳过' });
        continue;
      }
      let st;
      try {
        st = fs.lstatSync(oldPath);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;
      const oldBuf = fs.readFileSync(oldPath);
      const actualSha = hashInstalledFile(oldRel, oldBuf);
      const rawSha = sha256Buffer(oldBuf);
      if (actualSha === expectedSha || rawSha === expectedSha) {
        removedObsolete.push(oldRel);
        obsoleteToUnlink.push(oldPath);
        touchedObsoleteDirs.add(path.dirname(oldPath));
      } else {
        keptObsolete.push({ rel: oldRel, reason: '文件已被用户修改，已保留' });
      }
    }
  }

  if (opts.dryRun) {
    logger.log(`[dry-run] 预览安装 plugin：${opts.source} -> ${opts.dest}`);
    logger.log(`[dry-run] 将要安装 ${fileEntries.length} 个运行时文件：`);
    for (const item of fileEntries) {
      logger.log(`  + ${item.rel}`);
    }
    if (removedObsolete.length > 0) {
      logger.log(`[dry-run] 将清理 ${removedObsolete.length} 个旧版残留文件：`);
      for (const rel of removedObsolete) {
        logger.log(`  - ${rel}`);
      }
    }
    if (keptObsolete.length > 0) {
      logger.log(`[dry-run] 将保留 ${keptObsolete.length} 个已修改的旧版文件：`);
      for (const item of keptObsolete) {
        logger.log(`  [保留] ${item.rel}（${item.reason}）`);
      }
    }
    if (repoOverride) {
      logger.log(
        `[dry-run] 将在 mcp_config.json 中覆写 --default-repo=${repoOverride.newRepo}（原值：${repoOverride.previousValues.join(', ')}）`
      );
    }
    if (plannedBackups.length > 0) {
      logger.log('[dry-run] 将先生成备份：');
      for (const b of plannedBackups) {
        logger.log(`  * ${b.targetPath} -> ${b.backupPath}`);
      }
    }
    logger.log(`[dry-run] 将写入清单：${manifestPath}`);
    return {
      ok: true,
      action: 'install',
      target: 'plugin',
      dryRun: true,
      dest: opts.dest,
      manifestPath,
      files: fileEntries.map((f) => f.rel),
      backups: plannedBackups.map((b) => b.backupPath),
      removedObsolete,
      keptObsolete,
      repoOverride,
    };
  }

  const backups = [];
  for (const rel of BACKUP_TARGETS) {
    const bak = createPluginBackupIfExists(opts.dest, rel, false);
    if (bak) backups.push(bak);
  }

  fs.mkdirSync(opts.dest, { recursive: true });
  const manifestFiles = {};
  for (const item of fileEntries) {
    writeFileAtomic(item.destPath, item.buf);
    manifestFiles[item.rel] = item.sha256;
  }

  for (const oldPath of obsoleteToUnlink) {
    if (fs.existsSync(oldPath)) {
      fs.unlinkSync(oldPath);
    }
  }
  if (touchedObsoleteDirs.size > 0) {
    cleanupEmptyDirs(touchedObsoleteDirs, opts.dest, false, { includeRoot: false });
  }

  const manifest = {
    schemaVersion: 2,
    installedAt: new Date().toISOString(),
    files: manifestFiles,
  };
  writeFileAtomic(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

  logger.log(`已完成 plugin 安装：${opts.dest}（共 ${fileEntries.length} 个运行时文件）`);
  if (removedObsolete.length > 0) {
    logger.log(`已清理 ${removedObsolete.length} 个旧版残留文件`);
  }
  for (const item of keptObsolete) {
    logger.log(`  [保留] ${item.rel}（${item.reason}）`);
  }
  if (repoOverride) {
    logger.log(`已覆写 mcp_config.json 中的 --default-repo=${repoOverride.newRepo}`);
  }
  for (const bak of backups) {
    logger.log(`已生成备份：${bak}`);
  }

  return {
    ok: true,
    action: 'install',
    target: 'plugin',
    dryRun: false,
    dest: opts.dest,
    manifestPath,
    files: fileEntries.map((f) => f.rel),
    backups,
    removedObsolete,
    keptObsolete,
    repoOverride,
  };
}

/**
 * 执行 plugin 模式校验（--check）。
 */
function checkPlugin(opts, logger) {
  const manifestPath = path.join(opts.dest, MANIFEST_FILENAME);
  const { manifest, error } = readManifest(manifestPath);
  if (error) {
    logger.error(error);
    return {
      ok: false,
      action: 'check',
      target: 'plugin',
      checked: 0,
      errors: [error],
      warnings: [],
    };
  }

  const errors = [];
  const warnings = [];
  const manifestEntries = Object.entries(manifest.files);

  for (const [rel, expectedSha] of manifestEntries) {
    let destPath;
    try {
      destPath = resolveUnderRoot(opts.dest, rel);
    } catch (err) {
      errors.push(err.message);
      continue;
    }

    if (!fs.existsSync(destPath)) {
      errors.push(`已安装文件缺失：${rel}`);
      continue;
    }
    const destBuf = fs.readFileSync(destPath);
    const actualSha = hashInstalledFile(rel, destBuf);
    const rawSha = sha256Buffer(destBuf);
    if (actualSha !== expectedSha && rawSha !== expectedSha) {
      errors.push(`文件哈希不一致（可能已被修改或损坏）：${rel}`);
    }
  }

  // 若显式传入 --repo，核对目标 mcp_config.json 中的 --default-repo=
  if (opts.repo !== null) {
    const destMcp = resolveUnderRoot(opts.dest, 'mcp_config.json');
    if (fs.existsSync(destMcp)) {
      try {
        const { repoValues } = parseMcpConfig(fs.readFileSync(destMcp, 'utf8'));
        if (repoValues.length === 0 || !repoValues.every((v) => v === opts.repo)) {
          errors.push(`mcp_config.json 中的 --default-repo= 与预期不符（预期：${opts.repo}，实际：${repoValues.join(', ') || '无'}）`);
        }
      } catch (err) {
        errors.push(`目标 mcp_config.json 解析失败：${err.message}`);
      }
    }
  }

  // 对照当前源仓库（若存在）
  if (fs.existsSync(opts.source) && fs.statSync(opts.source).isDirectory()) {
    const sourceFiles = collectSourceFiles(opts.source);
    const sourceSet = new Set(sourceFiles);

    for (const rel of sourceFiles) {
      if (!(rel in manifest.files)) {
        errors.push(`源仓库存在未安装的新文件：${rel}`);
        continue;
      }
      const srcBuf = fs.readFileSync(path.join(opts.source, ...rel.split('/')));
      const srcSha = hashInstalledFile(rel, srcBuf);
      if (srcSha === manifest.files[rel] || sha256Buffer(srcBuf) === manifest.files[rel]) continue;

      if (rel === 'mcp_config.json') {
        const destMcp = resolveUnderRoot(opts.dest, 'mcp_config.json');
        if (fs.existsSync(destMcp)) {
          try {
            const srcParsed = parseMcpConfig(srcBuf.toString('utf8')).parsed;
            const destParsed = parseMcpConfig(fs.readFileSync(destMcp, 'utf8')).parsed;
            if (normalizeMcpConfigStructure(srcParsed) === normalizeMcpConfigStructure(destParsed)) {
              // 仅 --default-repo= 不同（例如安装时使用了 --repo 覆写），视为兼容
              continue;
            }
          } catch {
            // 解析失败交由下方报错
          }
        }
      }

      errors.push(`源仓库文件已更新（与安装清单不一致）：${rel}`);
    }

    for (const rel of Object.keys(manifest.files)) {
      if (!sourceSet.has(rel)) {
        errors.push(`安装清单中包含源仓库已移除的文件：${rel}`);
      }
    }
  } else {
    warnings.push(`源目录不存在，仅完成本地清单校验：${opts.source}`);
  }

  const ok = errors.length === 0;
  if (ok) {
    logger.log(`plugin 校验通过：共检查 ${manifestEntries.length} 个文件`);
  } else {
    logger.error(`plugin 校验失败（共 ${errors.length} 个问题）：`);
    for (const err of errors) {
      logger.error(`  - ${err}`);
    }
  }

  return {
    ok,
    action: 'check',
    target: 'plugin',
    checked: manifestEntries.length,
    errors,
    warnings,
  };
}

/**
 * 执行 plugin 模式安全卸载（--uninstall）。
 */
function uninstallPlugin(opts, logger) {
  if (isSamePath(opts.source, opts.dest)) {
    throw new Error(`源目录与目标目录相同（${opts.dest}），已拒绝卸载以防误删源仓库`);
  }

  const manifestPath = path.join(opts.dest, MANIFEST_FILENAME);
  const { manifest, error } = readManifest(manifestPath);
  if (error) {
    logger.error(error);
    return {
      ok: false,
      action: 'uninstall',
      target: 'plugin',
      dryRun: opts.dryRun,
      removed: [],
      kept: [],
      missing: [],
      manifestRemoved: false,
      removedBackupDir: null,
      removedDirs: [],
      errors: [error],
    };
  }

  const removed = [];
  const kept = [];
  const missing = [];
  const touchedDirs = new Set();

  for (const [rel, expectedSha] of Object.entries(manifest.files)) {
    const destPath = resolveUnderRoot(opts.dest, rel);
    if (!fs.existsSync(destPath)) {
      missing.push(rel);
      continue;
    }

    const destBuf = fs.readFileSync(destPath);
    const actualSha = hashInstalledFile(rel, destBuf);
    const rawSha = sha256Buffer(destBuf);
    if (actualSha === expectedSha || rawSha === expectedSha) {
      removed.push(rel);
      touchedDirs.add(path.dirname(destPath));
      if (!opts.dryRun) {
        fs.unlinkSync(destPath);
      }
    } else {
      kept.push({ rel, reason: '文件已被用户修改，已保留' });
    }
  }

  let manifestRemoved = false;
  let removedBackupDir = null;
  if (kept.length === 0) {
    manifestRemoved = true;
    if (!opts.dryRun && fs.existsSync(manifestPath)) {
      fs.unlinkSync(manifestPath);
    }
    const backupDir = getPluginBackupDir(opts.dest);
    if (fs.existsSync(backupDir)) {
      removedBackupDir = backupDir;
      if (!opts.dryRun) {
        fs.rmSync(backupDir, { recursive: true, force: true });
      }
    }
  }

  const removedDirs = opts.dryRun
    ? []
    : cleanupEmptyDirs(touchedDirs, opts.dest, false);

  const prefix = opts.dryRun ? '[dry-run] ' : '';
  logger.log(`${prefix}plugin 卸载完成：将移除/已移除 ${removed.length} 个文件，保留 ${kept.length} 个用户修改文件`);
  for (const item of kept) {
    logger.log(`  [保留] ${item.rel}（${item.reason}）`);
  }
  if (kept.length > 0) {
    logger.log(`  [提示] 因存在保留文件，已保留清单：${manifestPath}`);
  } else if (manifestRemoved) {
    logger.log(`  ${prefix}已移除安装清单：${manifestPath}`);
  }
  if (removedBackupDir) {
    logger.log(`  ${prefix}${opts.dryRun ? '将移除' : '已移除'}备份目录：${removedBackupDir}`);
  }

  return {
    ok: true,
    action: 'uninstall',
    target: 'plugin',
    dryRun: opts.dryRun,
    removed,
    kept,
    missing,
    manifestRemoved,
    removedBackupDir,
    removedDirs,
    errors: [],
  };
}

/**
 * 检查规则文件同级目录是否存在非空 AGENTS.override.md。
 * @param {string} rulesFile
 * @returns {string|null} 返回冲突文件路径，无冲突返回 null
 */
function findAgentsOverrideConflict(rulesFile) {
  const baseName = path.basename(rulesFile).toLowerCase();
  if (baseName === 'agents.override.md') return null;

  const overridePath = path.join(path.dirname(rulesFile), 'AGENTS.override.md');
  if (!fs.existsSync(overridePath)) return null;
  try {
    const stat = fs.statSync(overridePath);
    if (!stat.isFile()) return null;
    const content = fs.readFileSync(overridePath, 'utf8');
    return content.trim().length > 0 ? overridePath : null;
  } catch {
    return null;
  }
}

/**
 * 统计子串在文本中的出现位置。
 * @param {string} text
 * @param {string} needle
 * @returns {number[]}
 */
function findAllIndices(text, needle) {
  const indices = [];
  let from = 0;
  while (true) {
    const idx = text.indexOf(needle, from);
    if (idx === -1) break;
    indices.push(idx);
    from = idx + needle.length;
  }
  return indices;
}

/**
 * 生成包含成对标记的规则块。
 * @param {string} eol
 * @returns {string}
 */
function buildRulesBlock(eol) {
  const body = DEFAULT_RULES_BODY.replace(/\n/g, eol);
  return `${RULES_START_MARKER}${eol}${body}${eol}${RULES_END_MARKER}`;
}

/**
 * 校验并定位规则文件中的标记区。
 * @param {string} content
 * @returns {{ state: 'none'|'valid'|'corrupt', start?: number, end?: number, error?: string }}
 */
function inspectRulesMarkers(content) {
  const starts = findAllIndices(content, RULES_START_MARKER);
  const ends = findAllIndices(content, RULES_END_MARKER);

  if (starts.length === 0 && ends.length === 0) {
    return { state: 'none' };
  }
  if (starts.length !== 1 || ends.length !== 1 || starts[0] > ends[0]) {
    return {
      state: 'corrupt',
      error: '规则文件中的 cat-emoji 标记区不成对或顺序异常，请手动检查后再操作',
    };
  }
  return {
    state: 'valid',
    start: starts[0],
    end: ends[0] + RULES_END_MARKER.length,
  };
}

/**
 * 执行 rules 模式安装/更新。
 */
function installRules(opts, logger) {
  if (!opts.allowOverride) {
    const conflictPath = findAgentsOverrideConflict(opts.rulesFile);
    if (conflictPath) {
      throw new Error(
        `检测到同级目录存在非空的 AGENTS.override.md（${conflictPath}），它可能会覆盖 ${path.basename(opts.rulesFile)}。请改用 --rules-file 指向它，或添加 --allow-override 显式忽略。`
      );
    }
  }

  const exists = fs.existsSync(opts.rulesFile);
  const original = exists ? fs.readFileSync(opts.rulesFile, 'utf8') : '';
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const block = buildRulesBlock(eol);

  const markerInfo = inspectRulesMarkers(original);
  if (markerInfo.state === 'corrupt') {
    throw new Error(markerInfo.error);
  }

  let updated;
  let mode;
  if (markerInfo.state === 'valid') {
    updated = original.slice(0, markerInfo.start) + block + original.slice(markerInfo.end);
    mode = 'updated';
  } else if (original.length === 0) {
    updated = `${block}${eol}`;
    mode = 'created';
  } else {
    let separator = '';
    if (original.endsWith(`${eol}${eol}`)) {
      separator = '';
    } else if (original.endsWith(eol)) {
      separator = eol;
    } else {
      separator = `${eol}${eol}`;
    }
    updated = `${original}${separator}${block}${eol}`;
    mode = 'appended';
  }

  const changed = !exists || updated !== original;
  const plannedBackup = exists && changed ? getBackupPath(opts.rulesFile) : null;

  if (opts.dryRun) {
    logger.log(`[dry-run] 预览 rules 操作（${mode}）：${opts.rulesFile}`);
    if (plannedBackup) {
      logger.log(`[dry-run] 将先生成备份：${plannedBackup}`);
    }
    return {
      ok: true,
      action: 'install',
      target: 'rules',
      dryRun: true,
      rulesFile: opts.rulesFile,
      mode,
      changed,
      backups: plannedBackup ? [plannedBackup] : [],
    };
  }

  const backups = [];
  if (exists && changed) {
    const bak = createBackupIfExists(opts.rulesFile, false);
    if (bak) backups.push(bak);
  }

  if (changed) {
    writeFileAtomic(opts.rulesFile, updated);
  }

  logger.log(`已完成 rules ${changed ? mode : '无变更'}：${opts.rulesFile}`);
  for (const bak of backups) {
    logger.log(`已生成备份：${bak}`);
  }

  return {
    ok: true,
    action: 'install',
    target: 'rules',
    dryRun: false,
    rulesFile: opts.rulesFile,
    mode: changed ? mode : 'unchanged',
    changed,
    backups,
  };
}

/**
 * 执行 rules 模式校验（--check）。
 */
function checkRules(opts, logger) {
  const errors = [];
  const warnings = [];

  const conflictPath = findAgentsOverrideConflict(opts.rulesFile);
  if (conflictPath && !opts.allowOverride) {
    warnings.push(`同级目录存在非空的 AGENTS.override.md：${conflictPath}`);
  }

  if (!fs.existsSync(opts.rulesFile)) {
    errors.push(`规则文件不存在：${opts.rulesFile}`);
  } else {
    const content = fs.readFileSync(opts.rulesFile, 'utf8');
    const markerInfo = inspectRulesMarkers(content);
    if (markerInfo.state === 'none') {
      errors.push(`规则文件中未找到成对的 cat-emoji 标记区：${opts.rulesFile}`);
    } else if (markerInfo.state === 'corrupt') {
      errors.push(markerInfo.error);
    }
  }

  const ok = errors.length === 0;
  if (ok) {
    logger.log(`rules 校验通过：${opts.rulesFile}`);
  } else {
    logger.error(`rules 校验失败：${errors.join('；')}`);
  }

  return {
    ok,
    action: 'check',
    target: 'rules',
    rulesFile: opts.rulesFile,
    errors,
    warnings,
  };
}

/**
 * 从规则文件中剥离成对标记区，同时尽量保留其他所有规则与原有空行结构。
 * @param {string} original
 * @param {number} start
 * @param {number} end
 * @returns {string}
 */
function stripRulesBlock(original, start, end) {
  const before = original.slice(0, start);
  const after = original.slice(end);

  // 清除紧邻标记块后的单个换行（若存在）
  const afterTrimmed = after.replace(/^\r?\n/, '');

  if (before.length === 0) {
    return afterTrimmed.replace(/^(\r?\n)+/, '');
  }
  if (afterTrimmed.length === 0) {
    return before.replace(/(\r?\n)+$/, (match) => {
      const eol = match.includes('\r\n') ? '\r\n' : '\n';
      return eol;
    });
  }

  // 标记区前后都有用户内容时，合并多余空行，避免原本紧邻的两段黏成一行
  const beforeClean = before.replace(/(\r?\n)+$/, '');
  const afterClean = afterTrimmed.replace(/^(\r?\n)+/, '');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  return `${beforeClean}${eol}${eol}${afterClean}`;
}

/**
 * 执行 rules 模式卸载（--uninstall）。
 */
function uninstallRules(opts, logger) {
  if (!fs.existsSync(opts.rulesFile)) {
    logger.log(`规则文件不存在，无需卸载：${opts.rulesFile}`);
    return {
      ok: true,
      action: 'uninstall',
      target: 'rules',
      dryRun: opts.dryRun,
      rulesFile: opts.rulesFile,
      changed: false,
      backups: [],
      errors: [],
    };
  }

  const original = fs.readFileSync(opts.rulesFile, 'utf8');
  const markerInfo = inspectRulesMarkers(original);
  if (markerInfo.state === 'corrupt') {
    throw new Error(markerInfo.error);
  }
  if (markerInfo.state === 'none') {
    logger.log(`规则文件中未找到 cat-emoji 标记区，无需卸载：${opts.rulesFile}`);
    return {
      ok: true,
      action: 'uninstall',
      target: 'rules',
      dryRun: opts.dryRun,
      rulesFile: opts.rulesFile,
      changed: false,
      backups: [],
      errors: [],
    };
  }

  const updated = stripRulesBlock(original, markerInfo.start, markerInfo.end);
  const plannedBackup = getBackupPath(opts.rulesFile);

  if (opts.dryRun) {
    logger.log(`[dry-run] 将从 ${opts.rulesFile} 中剥离 cat-emoji 标记区`);
    logger.log(`[dry-run] 将先生成备份：${plannedBackup}`);
    return {
      ok: true,
      action: 'uninstall',
      target: 'rules',
      dryRun: true,
      rulesFile: opts.rulesFile,
      changed: true,
      backups: [plannedBackup],
      errors: [],
    };
  }

  const backupPath = createBackupIfExists(opts.rulesFile, false);
  writeFileAtomic(opts.rulesFile, updated);
  logger.log(`已从 ${opts.rulesFile} 剥离 cat-emoji 标记区`);
  if (backupPath) {
    logger.log(`已生成备份：${backupPath}`);
  }

  return {
    ok: true,
    action: 'uninstall',
    target: 'rules',
    dryRun: false,
    rulesFile: opts.rulesFile,
    changed: true,
    backups: backupPath ? [backupPath] : [],
    errors: [],
  };
}

/**
 * CLI 主入口函数（同步返回结构化结果对象，方便测试与脚本调用）。
 * @param {string[]} [argv]
 * @param {{ log?: Function, error?: Function }} [io]
 * @returns {object}
 */
export function runCli(argv = process.argv.slice(2), io = {}) {
  const logger = {
    log: io.log ?? ((msg) => console.log(msg)),
    error: io.error ?? ((msg) => console.error(msg)),
  };

  try {
    const opts = parseArgs(argv);
    if (opts.help) {
      logger.log(formatHelp());
      return { ok: true, action: 'help', errors: [] };
    }

    if (opts.target === 'plugin') {
      if (opts.check) return checkPlugin(opts, logger);
      if (opts.uninstall) return uninstallPlugin(opts, logger);
      return installPlugin(opts, logger);
    }

    if (opts.check) return checkRules(opts, logger);
    if (opts.uninstall) return uninstallRules(opts, logger);
    return installRules(opts, logger);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logger.error(message);
    return { ok: false, errors: [message] };
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    const entry = path.resolve(process.argv[1]);
    const self = path.resolve(fileURLToPath(import.meta.url));
    if (process.platform === 'win32') {
      return entry.toLowerCase() === self.toLowerCase();
    }
    return entry === self;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const result = runCli(process.argv.slice(2));
  if (!result.ok) {
    process.exitCode = 1;
  }
}
