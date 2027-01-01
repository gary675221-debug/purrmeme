import crypto from "node:crypto";
import { statSync, watch as fsWatch } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export const VALID_FREQUENCIES = ["always", "active", "mood", "battle_only"];

export const FREQUENCY_LABELS = {
  always: "每轮都发",
  active: "活跃",
  mood: "看气氛",
  battle_only: "仅斗图",
};

export const FREQUENCY_RULES = {
  always:
    "日常闲聊、完成任务、夸夸吐槽、情绪共鸣时，只要不是严肃排查致命报错或用户明确要求纯文本，每轮都调用 `send_emoji` 发 1 张。",
  active:
    "大多数轻松互动、完成阶段任务、安慰/庆祝时发 1 张；简短事实问答可不发。",
  mood:
    "仅在情绪波动明显、重大里程碑完成、撒娇/吐槽/明确共鸣时发 1 张。",
  battle_only:
    "日常回答**禁止主动发图**；仅在用户发来 `[表情: ...]` 或明确要求发表情包时回敬 1 张。",
};

export const DEFAULT_SETTINGS = {
  frequency: "always",
  recent: [],
  favorites: [],
  repoDir: null,
};

export const IMAGE_MIME = new Map([
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".png", "image/png"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
]);

export const MAX_IMAGE_BYTES = 720 * 1024;
export const MAX_CACHE_BYTES = 24 * 1024 * 1024;
export const MAX_CACHE_ENTRIES = 320;
const MAX_SCAN_DEPTH = 3;
const CACHE_FRESH_TTL_MS = 30_000;
const RECENT_FLUSH_DEBOUNCE_MS = 400;
const STAT_CONCURRENCY = 16;
const HASH_CONCURRENCY = 8;
const SKIP_DIRS = new Set([".git", "node_modules", "scripts", "docs", "test", ".originals-backup"]);
const TEMP_FILE_RE = /\.tmp(\.|$)/i;
const RULES_START_MARKER = "<!-- CAT_EMOJI_DYNAMIC_START -->";
const RULES_END_MARKER = "<!-- CAT_EMOJI_DYNAMIC_END -->";

const SYNONYM_GROUPS = [
  ["委屈", "哭哭", "难过", "求安慰", "欺负", "求哄", "含泪", "飞机耳", "呜呜", "大哭", "可怜"],
  ["开心", "贴贴", "高兴", "喜欢", "爱你", "感谢", "拥抱", "亲昵", "好耶", "比心", "快乐", "爱了", "欢呼"],
  ["生气", "超凶", "炸毛", "哈气", "奶凶", "护食", "威慑", "气鼓鼓", "愤怒", "哼", "哼哼"],
  ["震惊", "惊呆", "离谱", "吃瓜", "反转", "不敢置信", "吃惊", "惊讶", "啊", "吓一跳"],
  ["聪明", "得意", "厉害", "搞定", "骄傲", "庆祝", "完成", "超棒", "点赞", "牛", "棒", "夸夸"],
  ["偷看", "暗中观察", "围观", "潜水", "好奇", "窥屏", "偷偷看", "盯", "在吗"],
  ["反击", "反弹", "回怼", "笨蛋", "傲娇", "斗图", "反杀", "达咩", "拒绝", "不行"],
  ["零食", "小鱼干", "投喂", "奖励", "打劫", "好吃", "开饭", "干饭", "分你一口", "奶茶"],
  ["摸摸", "顺毛", "求夸", "撒娇", "期待", "求宠", "摸头", "乖", "星星眼", "蹭蹭"],
  ["害羞", "脸红", "捂脸", "别看我", "羞涩", "扭捏", "不好意思", "对戳"],
  ["加油", "打气", "鼓励", "元气", "冲", "奥利给", "棒棒"],
  ["早安", "早呀", "早上好", "你好", "嗨", "打招呼", "挥手", "上线"],
  ["晚安", "好梦", "睡觉", "困了", "好困", "打哈欠", "睡了"],
  ["摸鱼", "钓鱼", "下班", "先撤", "溜了", "摆烂", "燃尽", "不行了", "累瘫", "灵魂出窍"],
  ["加班", "赶工", "码字", "敲键盘", "别催", "在做了", "等我一下", "忙碌", "工作", "搬砖"],
  ["收到", "好的", "OK", "没问题", "盖章", "敬礼", "马上到", "交作业"],
  ["抱抱", "抱一下", "安慰", "暖心", "撑伞", "关心", "治愈"],
  ["道歉", "对不起", "我错啦", "求饶", "求原谅", "错了", "拜托", "求求"],
  ["思考", "想想", "琢磨", "认真", "笔记", "分析", "灵光"],
  ["疑惑", "问号", "不懂", "喵", "这合理吗", "质疑", "发懵"],
  ["无语", "尴尬", "汗颜", "死鱼眼", "黑线", "社死", "流汗", "叹气"],
  ["崩溃", "抓狂", "救命", "脑容量", "没电", "卡顿", "掉线", "网络"],
  ["老板大气", "发财", "干杯", "友谊", "奇迹", "许愿", "谢谢老板"],
  ["已读不回", "高冷", "墨镜", "看看是谁", "你没事吧", "对线", "小声说", "八卦"],
];

const SYNONYM_TERM_TO_GROUPS = new Map();
for (const group of SYNONYM_GROUPS) {
  const lowerGroup = group.map((w) => w.toLowerCase());
  for (const term of lowerGroup) {
    let list = SYNONYM_TERM_TO_GROUPS.get(term);
    if (!list) {
      list = [];
      SYNONYM_TERM_TO_GROUPS.set(term, list);
    }
    list.push(lowerGroup);
  }
}

const FALLBACK_PREFERRED_IDS = [
  "tietie", "pat", "sh-baoyixia", "gc-bixin", "lg-yay", "sd-kaixin", "proud", "sh-guai",
];

// ---------------------------------------------------------------------------
// 串行写队列 + 原子写盘 + 安全读 JSON
// ---------------------------------------------------------------------------

const writeQueues = new Map();

function normalizeKey(p) {
  const resolved = path.resolve(String(p));
  return process.platform === "win32" || process.platform === "darwin" ? resolved.toLowerCase() : resolved;
}

export async function withWriteQueue(key, fn) {
  const qk = normalizeKey(key);
  const prev = writeQueues.get(qk) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  writeQueues.set(qk, next);
  try {
    return await next;
  } finally {
    if (writeQueues.get(qk) === next) writeQueues.delete(qk);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function atomicWriteFile(filePath, content) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  let renamed = false;
  try {
    await fs.writeFile(tmpPath, content, "utf8");
    let lastErr = null;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        await fs.rename(tmpPath, filePath);
        renamed = true;
        return;
      } catch (err) {
        lastErr = err;
        if ((err?.code === "EPERM" || err?.code === "EBUSY") && attempt < 3) {
          await sleep(50 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  } finally {
    if (!renamed) await fs.unlink(tmpPath).catch(() => {});
  }
}

async function readJsonSafe(filePath, fallback, { backupOnCorrupt = false } = {}) {
  let raw;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { ok: false, missing: true, value: fallback };
    console.error(`[cat-emoji] 读取 JSON 失败 (${filePath}):`, err);
    return { ok: false, error: err, value: fallback };
  }
  try {
    return { ok: true, value: JSON.parse(raw.replace(/^\uFEFF/, "")) };
  } catch (err) {
    let backupPath = null;
    if (backupOnCorrupt) {
      backupPath = `${filePath}.corrupt.${Date.now()}`;
      console.error(`[cat-emoji] JSON 损坏 (${filePath})，备份至 ${backupPath}:`, err?.message || err);
      await fs.rename(filePath, backupPath).catch(() => {});
    } else {
      console.error(`[cat-emoji] JSON 语法异常 (${filePath}，只读模式不重命名原文件):`, err?.message || err);
    }
    return { ok: false, corrupted: true, backupPath, error: err, value: fallback };
  }
}

// ---------------------------------------------------------------------------
// CLI 参数与路径安全校验
// ---------------------------------------------------------------------------

function isUnexpandedPlaceholder(val) {
  return /^\$\{[^}]+\}$/.test(val);
}

export function parseServerArgs(argv = process.argv.slice(2), fallbackDataDir = "") {
  const res = { defaultRepo: "", dataDir: fallbackDataDir, rulesFile: "" };
  const map = { "--default-repo": "defaultRepo", "--data-dir": "dataDir", "--rules-file": "rulesFile" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || "");
    const eq = arg.indexOf("=");
    let key = null;
    let rawVal = "";
    if (eq > 0 && map[arg.slice(0, eq)]) {
      key = map[arg.slice(0, eq)];
      rawVal = arg.slice(eq + 1);
    } else if (map[arg] && i + 1 < argv.length) {
      key = map[arg];
      rawVal = String(argv[++i] || "");
    }
    if (key) {
      const cleaned = rawVal.trim();
      if (cleaned && !isUnexpandedPlaceholder(cleaned)) {
        res[key] = cleaned;
      }
    }
  }
  return res;
}

const WINDOWS_DRIVE_RE = /^[a-zA-Z]:[\\/]/;
const POSIX_ROOT_RE = /^\//;

function stripOuterQuotes(value) {
  let raw = String(value ?? "").trim();
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    raw = raw.slice(1, -1).trim();
  }
  return raw;
}

export function expandUserPath(dirPath, homeDir = os.homedir()) {
  const raw = stripOuterQuotes(dirPath);
  if (!raw) return "";
  if (raw === "~") return homeDir;
  if (raw.startsWith("~/") || raw.startsWith("~\\")) {
    return path.join(homeDir, raw.slice(2));
  }
  return raw;
}

export function isUncOrDevicePath(rawPath) {
  const trimmed = String(rawPath ?? "").trim();
  return trimmed.startsWith("\\\\") || trimmed.startsWith("//");
}

function isForeignPlatformPath(rawPath, platform = process.platform) {
  if (!rawPath) return false;
  if (platform !== "win32" && WINDOWS_DRIVE_RE.test(rawPath)) return true;
  if (platform === "win32" && POSIX_ROOT_RE.test(rawPath)) return true;
  return false;
}

function isExistingDirSync(dirPath) {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function hasManifestSync(dirPath) {
  try {
    return statSync(path.join(dirPath, "manifest.json")).isFile();
  } catch {
    return false;
  }
}

export function getCrossPlatformRepoCandidates(homeDir = os.homedir(), dataDir = "") {
  const list = [
    path.join(homeDir, "purrmeme-packs"),
    path.join(homeDir, "emoji"),
    path.join(homeDir, "cat-emoji-repo"),
    path.join(homeDir, "Desktop", "purrmeme-packs"),
    path.join(homeDir, "Desktop", "emoji"),
    path.join(homeDir, "Documents", "purrmeme-packs"),
    path.join(homeDir, "Documents", "emoji"),
    path.join(homeDir, ".gemini", "emoji"),
  ];
  if (dataDir) list.push(path.join(dataDir, "emoji"));
  return list;
}

export function resolveEffectiveRepoDir(settings, defaultRepo, dataDir, opts = {}) {
  const platform = opts.platform || process.platform;
  const homeDir = opts.homeDir || os.homedir();
  const env = opts.env || process.env;
  const dirExists = opts.dirExists || isExistingDirSync;
  const hasManifest = opts.hasManifest || hasManifestSync;

  const explicit = expandUserPath(settings?.repoDir, homeDir);
  if (explicit && !isForeignPlatformPath(explicit, platform)) {
    if (dirExists(explicit)) return explicit;
    // 用户在当前平台显式设置过路径但目录暂时移走时保留该路径以给出明确提示
    return explicit;
  }

  const fromEnv = expandUserPath(env?.CAT_EMOJI_REPO, homeDir);
  if (fromEnv && !isForeignPlatformPath(fromEnv, platform) && dirExists(fromEnv)) {
    return fromEnv;
  }

  const fromArg = expandUserPath(defaultRepo, homeDir);
  if (fromArg && !isForeignPlatformPath(fromArg, platform) && dirExists(fromArg)) {
    return fromArg;
  }

  // 自动探测常见跨平台目录：优先含 manifest.json 的目录，其次首个存在的目录
  const candidates = getCrossPlatformRepoCandidates(homeDir, dataDir);
  let firstExisting = "";
  for (const cand of candidates) {
    if (!dirExists(cand)) continue;
    if (hasManifest(cand)) return cand;
    if (!firstExisting) firstExisting = cand;
  }
  if (firstExisting) return firstExisting;

  if (fromEnv && !isForeignPlatformPath(fromEnv, platform)) return fromEnv;
  if (fromArg && !isForeignPlatformPath(fromArg, platform)) return fromArg;
  if (homeDir) return path.join(homeDir, "emoji");
  return dataDir ? path.join(dataDir, "emoji") : process.cwd();
}

export async function validateRepoDir(dirPath) {
  const raw = expandUserPath(dirPath);
  if (!raw) throw new Error("仓库路径不能为空。");
  if (isUncOrDevicePath(raw)) throw new Error(`拒绝访问网络共享（UNC）或设备路径：${raw}`);
  if (!path.isAbsolute(raw)) throw new Error(`仓库路径必须是绝对路径：${raw}`);
  const resolved = path.resolve(raw);
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch {
    throw new Error(`仓库目录不存在或无法访问：${resolved}`);
  }
  if (!stat.isDirectory()) throw new Error(`指定路径不是文件夹：${resolved}`);
  try {
    await fs.readdir(resolved);
  } catch {
    throw new Error(`仓库目录不可读：${resolved}`);
  }
  return await fs.realpath(resolved);
}

function isInsideRoot(realRoot, targetPath) {
  const rel = path.relative(realRoot, targetPath);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !rel.startsWith("../") &&
    !path.isAbsolute(rel)
  );
}

function blockPath(msg, detail) {
  console.error(`[cat-emoji] 拒绝越界图片路径: ${detail}`);
  throw new Error(msg);
}

export async function resolveSafeImagePath(repoRoot, relativeOrFullPath, cachedRealRoot = null) {
  if (!repoRoot || !relativeOrFullPath) blockPath("图片路径参数为空。", `${relativeOrFullPath}`);
  const raw = String(relativeOrFullPath).trim();
  if (!raw || raw.includes("\0")) blockPath("非法图片路径。", raw);
  if (isUncOrDevicePath(raw)) blockPath(`拒绝访问网络共享（UNC）或设备路径：${raw}`, raw);
  const realRoot = cachedRealRoot || (await fs.realpath(path.resolve(repoRoot)));
  const candidate = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(realRoot, raw);
  if (!isInsideRoot(realRoot, candidate)) blockPath("拒绝访问仓库目录之外的文件。", raw);
  let realFile;
  try {
    realFile = await fs.realpath(candidate);
  } catch {
    throw new Error(`图片文件不存在或无法读取：${raw}`);
  }
  if (!isInsideRoot(realRoot, realFile)) blockPath("拒绝通过符号链接访问仓库目录之外的文件。", `${raw} -> ${realFile}`);
  if (!IMAGE_MIME.has(path.extname(realFile).toLowerCase())) {
    throw new Error(`不支持的图片格式：${path.basename(realFile)}`);
  }
  return realFile;
}

// ---------------------------------------------------------------------------
// 设置持久化（内存缓存 + 400ms 防抖 recent 写盘 + 无竞态更新）
// ---------------------------------------------------------------------------

const settingsCache = new Map();
const pendingRecentFlush = new Map();

function settingsPathFor(dataDir) {
  return path.join(path.resolve(dataDir), "settings.json");
}

function sanitizeSettings(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const dedupe = (arr, limit) => {
    const out = [];
    const seen = new Set();
    if (!Array.isArray(arr)) return out;
    for (const v of arr) {
      const id = String(v ?? "").trim();
      if (id && !seen.has(id)) {
        seen.add(id);
        out.push(id);
        if (out.length >= limit) break;
      }
    }
    return out;
  };
  return {
    frequency: VALID_FREQUENCIES.includes(src.frequency) ? src.frequency : DEFAULT_SETTINGS.frequency,
    recent: dedupe(src.recent, 30),
    favorites: dedupe(src.favorites, 100),
    repoDir: typeof src.repoDir === "string" && src.repoDir.trim() ? src.repoDir.trim() : null,
  };
}

function mergeRecentIds(existing, ids) {
  const out = [];
  const seen = new Set();
  for (let i = ids.length - 1; i >= 0; i -= 1) {
    const id = String(ids[i] ?? "").trim();
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  for (const id of existing || []) {
    if (id && !seen.has(id)) {
      seen.add(id);
      out.push(id);
      if (out.length >= 30) break;
    }
  }
  return out.slice(0, 30);
}

function drainPendingRecent(key) {
  const pending = pendingRecentFlush.get(key);
  if (!pending) return [];
  clearTimeout(pending.timer);
  pendingRecentFlush.delete(key);
  return pending.ids;
}

export async function loadSettings(dataDir) {
  const filePath = settingsPathFor(dataDir);
  const key = normalizeKey(filePath);
  const cached = settingsCache.get(key);
  if (cached) return structuredClone(cached.value);
  const res = await readJsonSafe(filePath, DEFAULT_SETTINGS, { backupOnCorrupt: false });
  const value = sanitizeSettings(res.value);
  if (res.ok || res.missing) settingsCache.set(key, { value });
  return structuredClone(value);
}

export async function updateSettings(dataDir, patch = {}) {
  const filePath = settingsPathFor(dataDir);
  const key = normalizeKey(filePath);
  return await withWriteQueue(filePath, async () => {
    const pendingBefore = drainPendingRecent(key);
    const res = await readJsonSafe(filePath, DEFAULT_SETTINGS, { backupOnCorrupt: true });
    if (!res.ok && !res.missing && !res.corrupted) {
      throw new Error(`读取设置文件失败，已中止写入以防覆盖原配置：${res.error?.message || filePath}`);
    }
    const next = sanitizeSettings(res.value);

    if (patch.frequency !== undefined) {
      if (!VALID_FREQUENCIES.includes(patch.frequency)) {
        throw new Error(`不支持的发图频率：${patch.frequency}`);
      }
      next.frequency = patch.frequency;
    }

    // flushOnePending 传 markUsedIds 时，pendingBefore 较新；显式传 markUsedId 时，当前调用最新
    const orderedIds = [];
    if (Array.isArray(patch.markUsedIds)) orderedIds.push(...patch.markUsedIds);
    if (pendingBefore.length > 0) orderedIds.push(...pendingBefore);
    if (patch.markUsedId) orderedIds.push(patch.markUsedId);
    if (orderedIds.length > 0) next.recent = mergeRecentIds(next.recent, orderedIds);

    if (patch.toggleFavoriteId) {
      const id = String(patch.toggleFavoriteId).trim();
      if (id) {
        const idx = next.favorites.indexOf(id);
        if (idx >= 0) next.favorites.splice(idx, 1);
        else next.favorites.unshift(id);
        next.favorites = next.favorites.slice(0, 100);
      }
    }

    if (patch.repoDir !== undefined) {
      next.repoDir = patch.repoDir === null || patch.repoDir === "" ? null : await validateRepoDir(patch.repoDir);
    }

    const sanitized = sanitizeSettings(next);
    await atomicWriteFile(filePath, JSON.stringify(sanitized, null, 2) + "\n");

    // 合并异步落盘期间新入队的 pendingRecentFlush，防止旧快照覆盖内存态
    const latePending = pendingRecentFlush.get(key);
    const memValue = latePending?.ids?.length
      ? sanitizeSettings({ ...sanitized, recent: mergeRecentIds(sanitized.recent, latePending.ids) })
      : sanitized;
    settingsCache.set(key, { value: memValue });
    return structuredClone(memValue);
  });
}

async function flushOnePending(key) {
  const pending = pendingRecentFlush.get(key);
  if (!pending) return;
  const { dataDir, ids } = pending;
  clearTimeout(pending.timer);
  pendingRecentFlush.delete(key);
  if (!ids.length) return;
  try {
    await updateSettings(dataDir, { markUsedIds: ids });
  } catch (err) {
    console.error("[cat-emoji] 异步写回 recent 失败:", err?.message || err);
  }
}

export function markEmojiUsedAsync(dataDir, emojiId) {
  const id = String(emojiId ?? "").trim();
  if (!id || !dataDir) return null;
  const filePath = settingsPathFor(dataDir);
  const key = normalizeKey(filePath);

  const cached = settingsCache.get(key);
  if (cached) {
    cached.value = sanitizeSettings({
      ...cached.value,
      recent: mergeRecentIds(cached.value.recent, [id]),
    });
  }

  let entry = pendingRecentFlush.get(key);
  if (!entry) {
    entry = { dataDir, ids: [], timer: null };
    pendingRecentFlush.set(key, entry);
  }
  const idx = entry.ids.indexOf(id);
  if (idx >= 0) entry.ids.splice(idx, 1);
  entry.ids.push(id);
  if (entry.ids.length > 30) entry.ids.splice(0, entry.ids.length - 30);

  clearTimeout(entry.timer);
  entry.timer = setTimeout(() => void flushOnePending(key), RECENT_FLUSH_DEBOUNCE_MS);
  if (typeof entry.timer.unref === "function") entry.timer.unref();
  return cached ? structuredClone(cached.value) : null;
}

export async function flushPendingSettings() {
  const keys = [...pendingRecentFlush.keys()];
  if (keys.length > 0) await Promise.allSettled(keys.map((k) => flushOnePending(k)));
  if (writeQueues.size > 0) await Promise.allSettled([...writeQueues.values()]);
}

// ---------------------------------------------------------------------------
// 字节级图片 LRU 缓存 + 零 syscall 热读取 + fs.watch 失效
// ---------------------------------------------------------------------------

const imageCache = new Map();
let imageCacheTotalBytes = 0;
const hashCache = new Map();
const catalogCache = new Map();
const inFlightLoads = new Map();
const repoWatchers = new Map();
let cacheGeneration = 0;

function deleteCacheKey(key) {
  const old = imageCache.get(key);
  if (!old) return;
  imageCache.delete(key);
  imageCacheTotalBytes = Math.max(0, imageCacheTotalBytes - old.bytes);
}

function setCacheEntry(key, value) {
  deleteCacheKey(key);
  if (value.bytes > MAX_CACHE_BYTES) return;
  imageCache.set(key, value);
  imageCacheTotalBytes += value.bytes;
  while (imageCacheTotalBytes > MAX_CACHE_BYTES || imageCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = imageCache.keys().next().value;
    if (oldestKey === undefined) break;
    deleteCacheKey(oldestKey);
  }
}

function closeRepoWatchers(repoKey) {
  const list = repoWatchers.get(repoKey);
  if (!list) return;
  for (const w of list) {
    try { w.close(); } catch { /* ignore */ }
  }
  repoWatchers.delete(repoKey);
}

function attachRepoWatchers(repoKey, dirs) {
  closeRepoWatchers(repoKey);
  const watchers = [];
  for (const dir of dirs.slice(0, 64)) {
    try {
      const w = fsWatch(dir, { persistent: false }, () => {
        const c = catalogCache.get(repoKey);
        if (c) c.dirty = true;
      });
      w.on("error", () => {});
      watchers.push(w);
    } catch {
      // 某些文件系统不支持 watch，依靠 30s TTL 兜底
    }
  }
  if (watchers.length > 0) repoWatchers.set(repoKey, watchers);
}

export function closeAllWatchers() {
  for (const key of [...repoWatchers.keys()]) closeRepoWatchers(key);
}

export function invalidateRepoCache(repoDir = null, { keepImageCache = false } = {}) {
  cacheGeneration += 1;
  if (!repoDir) {
    catalogCache.clear();
    inFlightLoads.clear();
    closeAllWatchers();
    if (!keepImageCache) {
      imageCache.clear();
      imageCacheTotalBytes = 0;
      hashCache.clear();
    }
    return;
  }
  const key = normalizeKey(repoDir);
  catalogCache.delete(key);
  inFlightLoads.delete(key);
  closeRepoWatchers(key);
  if (!keepImageCache) {
    const prefix = key.endsWith(path.sep) ? key : `${key}${path.sep}`;
    for (const k of [...imageCache.keys()]) {
      if (k.startsWith(prefix)) deleteCacheKey(k);
    }
    for (const k of [...hashCache.keys()]) {
      if (k.startsWith(prefix)) hashCache.delete(k);
    }
  }
}

export async function readImageDataUri(entry, { trusted = false } = {}) {
  if (!entry?.fullPath || !entry?.repoRoot) throw new Error("表情包条目缺少文件路径信息。");
  const safePath = trusted ? entry.fullPath : await resolveSafeImagePath(entry.repoRoot, entry.fullPath);
  const safeKey = normalizeKey(safePath);
  const stat = await fs.stat(safePath);
  entry.sizeBytes = stat.size;
  entry.oversized = stat.size > MAX_IMAGE_BYTES;
  if (stat.size === 0) {
    throw new Error(`图片「${entry.caption || entry.id}」为空文件（0 字节），无法读取。`);
  }
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new Error(`图片「${entry.caption || entry.id}」体积过大（${Math.round(stat.size / 1024)} KiB），超过 720 KiB 上限。`);
  }

  const cached = imageCache.get(safeKey);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    imageCache.delete(safeKey);
    imageCache.set(safeKey, cached);
    return cached.dataUri;
  }

  const buf = await fs.readFile(safePath);
  const mime = IMAGE_MIME.get(path.extname(safePath).toLowerCase()) || "image/png";
  const dataUri = `data:${mime};base64,${buf.toString("base64")}`;
  setCacheEntry(safeKey, { mtimeMs: stat.mtimeMs, size: stat.size, dataUri, bytes: dataUri.length });
  return dataUri;
}

// ---------------------------------------------------------------------------
// 并发工具 + 高速目录扫描 + Manifest 解析 + 倒排索引构建
// ---------------------------------------------------------------------------

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const count = Math.min(limit, items.length);
  await Promise.all(
    Array.from({ length: count }, async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        results[idx] = await worker(items[idx], idx);
      }
    })
  );
  return results;
}

function toPosixRel(rootDir, fullPath) {
  return path.relative(rootDir, fullPath).split(path.sep).join("/");
}

function normalizeManifestRelPath(rel) {
  return String(rel ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

function inferPackFromRelPath(relPosix, fallbackPackId) {
  const parts = relPosix.split("/").filter(Boolean);
  if (parts.length >= 3 && parts[0].toLowerCase() === "packs") return parts[1];
  if (parts.length >= 2) return parts[0];
  return fallbackPackId;
}

function makeSafeId(raw, fallback = "emoji") {
  const base = String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\.[^.]+$/, "")
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || fallback;
}

function normalizeTags(raw) {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[,，、\s]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const t = String(item ?? "").trim();
    if (t && !seen.has(t.toLowerCase())) {
      seen.add(t.toLowerCase());
      out.push(t);
    }
  }
  return out;
}

function upsertPack(packsMap, id, name, description = "") {
  const key = String(id || "").trim();
  if (!key) return;
  const prev = packsMap.get(key);
  if (!prev) {
    packsMap.set(key, { id: key, name: name || key, description: description || "" });
  } else {
    if (name && (!prev.name || prev.name === prev.id)) prev.name = name;
    if (description && !prev.description) prev.description = description;
  }
}

async function scanImageFilesRecursive(realRoot) {
  const pendingFiles = [];
  const watchedDirs = [realRoot];
  const visitedDirs = new Set([normalizeKey(realRoot)]);

  async function walk(currentDir, depth) {
    if (depth > MAX_SCAN_DEPTH) return;
    let dirents;
    try {
      dirents = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of dirents) {
      const name = d.name;
      if (name.startsWith(".") || SKIP_DIRS.has(name)) continue;
      const fullPath = path.join(currentDir, name);
      if (d.isDirectory()) {
        watchedDirs.push(fullPath);
        visitedDirs.add(normalizeKey(fullPath));
        await walk(fullPath, depth + 1);
      } else if (d.isSymbolicLink()) {
        try {
          const realTarget = await fs.realpath(fullPath);
          if (!isInsideRoot(realRoot, realTarget)) continue;
          const st = await fs.stat(realTarget);
          if (st.isDirectory()) {
            const dk = normalizeKey(realTarget);
            if (!visitedDirs.has(dk)) {
              visitedDirs.add(dk);
              watchedDirs.push(realTarget);
              await walk(realTarget, depth + 1);
            }
          } else if (
            st.isFile() &&
            !TEMP_FILE_RE.test(name) &&
            !TEMP_FILE_RE.test(path.basename(realTarget)) &&
            IMAGE_MIME.has(path.extname(realTarget).toLowerCase())
          ) {
            pendingFiles.push({ safePath: realTarget, stat: st });
          }
        } catch {
          // ignore broken symlink
        }
      } else if (d.isFile() && !TEMP_FILE_RE.test(name) && IMAGE_MIME.has(path.extname(name).toLowerCase())) {
        // 普通文件已在 realRoot 内且非符号链接，跳过昂贵的 NTFS fs.realpath！
        pendingFiles.push({ safePath: fullPath, stat: null });
      }
    }
  }

  await walk(realRoot, 0);

  const results = [];
  await runWithConcurrency(pendingFiles, STAT_CONCURRENCY, async (item) => {
    try {
      const st = item.stat || (await fs.stat(item.safePath));
      if (!st.isFile()) return;
      results.push({
        fullPath: item.safePath,
        relPath: toPosixRel(realRoot, item.safePath),
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
      });
    } catch {
      // 并发删除的文件跳过
    }
  });
  return { files: results, watchedDirs };
}

async function computeFileSha256(fullPath, mtimeMs, sizeBytes) {
  const key = normalizeKey(fullPath);
  const cached = hashCache.get(key);
  if (cached && cached.mtimeMs === mtimeMs && cached.size === sizeBytes) return cached.sha256;
  const buf = await fs.readFile(fullPath);
  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  hashCache.set(key, { mtimeMs, size: sizeBytes, sha256 });
  return sha256;
}

async function computeDuplicateHashesLazy(catalog) {
  const buckets = new Map();
  for (const e of catalog) {
    let list = buckets.get(e.sizeBytes);
    if (!list) {
      list = [];
      buckets.set(e.sizeBytes, list);
    }
    list.push(e);
  }
  const candidates = [];
  for (const list of buckets.values()) {
    if (list.length > 1) candidates.push(...list);
  }
  if (candidates.length === 0) return [];

  await runWithConcurrency(candidates, HASH_CONCURRENCY, async (e) => {
    try {
      e.sha256 = await computeFileSha256(e.fullPath, e.mtimeMs || 0, e.sizeBytes);
    } catch {
      // ignore
    }
  });

  const byHash = new Map();
  for (const e of candidates) {
    if (!e.sha256) continue;
    let ids = byHash.get(e.sha256);
    if (!ids) {
      ids = [];
      byHash.set(e.sha256, ids);
    }
    ids.push(e.id);
  }
  return [...byHash.entries()]
    .filter(([, ids]) => ids.length > 1)
    .map(([sha256, ids]) => ({ sha256, ids }));
}

function parseManifest(raw, defaultPackId) {
  const packsMap = new Map();
  if (!raw || typeof raw !== "object") return { packsMap, rawEmojis: [] };
  if (Array.isArray(raw.packs)) {
    for (const p of raw.packs) {
      if (p && typeof p.id === "string" && p.id.trim()) {
        upsertPack(packsMap, p.id.trim(), typeof p.name === "string" ? p.name.trim() : "", typeof p.description === "string" ? p.description.trim() : "");
      }
    }
  }
  const sourceList = Array.isArray(raw.emojis)
    ? raw.emojis
    : Array.isArray(raw.items)
      ? raw.items
      : [];
  const rawEmojis = [];
  for (const item of sourceList) {
    if (!item || typeof item !== "object") continue;
    const rawFile = item.file || item.path || item.filename;
    if (typeof rawFile !== "string" || !rawFile.trim()) continue;
    const rel = normalizeManifestRelPath(rawFile);
    const packId = (typeof item.pack === "string" && item.pack.trim()) || inferPackFromRelPath(rel, defaultPackId);
    upsertPack(packsMap, packId, packId);
    rawEmojis.push({
      id: typeof item.id === "string" ? item.id.trim() : "",
      pack: packId,
      file: rel,
      caption: typeof item.caption === "string" ? item.caption.trim() : typeof item.name === "string" ? item.name.trim() : typeof item.text === "string" ? item.text.trim() : "",
      mood: typeof item.mood === "string" ? item.mood.trim() : typeof item.emotion === "string" ? item.emotion.trim() : typeof item.description === "string" ? item.description.trim() : "",
      tags: normalizeTags(item.tags ?? item.keywords),
      sha256: typeof item.sha256 === "string" ? item.sha256.trim() : "",
    });
  }
  return { packsMap, rawEmojis };
}

function assignUniqueIds(entries) {
  const used = new Set();
  const ordered = [...entries].sort((a, b) => Number(a.unindexed) - Number(b.unindexed));
  for (const entry of ordered) {
    const base = makeSafeId(entry.id || path.basename(entry.file, path.extname(entry.file)), "emoji");
    const packSlug = makeSafeId(entry.pack, "pack");
    let candidate = base;
    if (used.has(candidate.toLowerCase())) {
      candidate = `${packSlug}-${base}`;
    }
    let suffix = 2;
    while (used.has(candidate.toLowerCase())) {
      candidate = `${packSlug}-${base}-${suffix++}`;
    }
    used.add(candidate.toLowerCase());
    entry.id = candidate;
  }
}

export function stripPublic(entry) {
  return {
    id: entry.id,
    pack: entry.pack,
    file: entry.file,
    caption: entry.caption,
    mood: entry.mood,
    tags: entry.tags,
    sha256: entry.sha256,
    sizeBytes: entry.sizeBytes,
    oversized: entry.oversized,
    unindexed: Boolean(entry.unindexed),
  };
}

// ---------------------------------------------------------------------------
// 预构建内存倒排索引（O(1) ID 查找 + 亚毫秒级检索）
// ---------------------------------------------------------------------------

function extractChineseBigrams(text) {
  const runs = String(text ?? "").match(/[\u4e00-\u9fa5]{2,}/g) || [];
  const out = [];
  for (const run of runs) {
    for (let i = 0; i < run.length - 1; i += 1) {
      out.push(run.slice(i, i + 2));
    }
  }
  return out;
}

function buildSearchIndex(catalog, packs) {
  const byId = new Map();
  const byIdLower = new Map();
  const packNameById = new Map(packs.map((p) => [p.id.toLowerCase(), (p.name || p.id).toLowerCase()]));
  const usableCatalog = [];
  const publicCatalog = new Array(catalog.length);
  const termToEntries = new Map();

  const addTerm = (term, entry) => {
    if (!term || term.length < 2) return;
    let set = termToEntries.get(term);
    if (!set) {
      set = new Set();
      termToEntries.set(term, set);
    }
    set.add(entry);
  };

  for (let i = 0; i < catalog.length; i += 1) {
    const e = catalog[i];
    byId.set(e.id, e);
    byIdLower.set(e.id.toLowerCase(), e);
    if (!e.oversized && e.sizeBytes > 0) usableCatalog.push(e);
    publicCatalog[i] = stripPublic(e);

    const idL = e.id.toLowerCase();
    const packL = String(e.pack || "").toLowerCase();
    const packNameL = packNameById.get(packL) || packL;
    const capL = String(e.caption || "").toLowerCase();
    const moodL = String(e.mood || "").toLowerCase();
    const tagsL = (e.tags || []).map((t) => String(t).toLowerCase());
    e._s = { idL, packL, packNameL, capL, moodL, tagsL, tagsSet: new Set(tagsL) };

    if (!e.oversized && e.sizeBytes > 0) {
      addTerm(idL, e);
      addTerm(packL, e);
      for (const t of tagsL) {
        addTerm(t, e);
        for (const bg of extractChineseBigrams(t)) addTerm(bg, e);
      }
      for (const field of [capL, moodL, packNameL]) {
        for (const bg of extractChineseBigrams(field)) addTerm(bg, e);
        const words = field.match(/[a-z0-9]{2,}/g) || [];
        for (const w of words) addTerm(w, e);
      }
    }
  }

  return { byId, byIdLower, usableCatalog, publicCatalog, termToEntries };
}

async function isCacheFresh(cached, manifestPath) {
  if (!cached || cached.dirty) return false;
  const now = Date.now();
  if (now - cached.checkedAt < CACHE_FRESH_TTL_MS) return true;

  // TTL 到期：并发检查 manifest、目录 mtime，以及少量超限文件是否已原地压缩恢复
  const targets = [
    { key: "manifest", p: manifestPath, expect: cached.manifestMtimeMs },
    ...cached.dirMtimes.map(([p, m]) => ({ key: p, p, expect: m })),
    ...cached.result.catalog
      .filter((e) => e.oversized)
      .slice(0, 12)
      .map((e) => ({ key: `ov:${e.id}`, p: e.fullPath, expect: e.mtimeMs })),
  ];
  const stats = await Promise.all(
    targets.map((t) => fs.stat(t.p).then((st) => st.mtimeMs).catch(() => -1))
  );
  for (let i = 0; i < targets.length; i += 1) {
    if (stats[i] !== targets[i].expect) return false;
  }
  cached.checkedAt = now;
  return true;
}

export async function loadRepo(repoDir, { forceRefresh = false, computeHashes = false } = {}) {
  const realRoot = await validateRepoDir(repoDir);
  const key = normalizeKey(realRoot);
  const manifestPath = path.join(realRoot, "manifest.json");

  if (!forceRefresh) {
    const cached = catalogCache.get(key);
    if (cached && (!computeHashes || cached.hashesComputed) && (await isCacheFresh(cached, manifestPath))) {
      return cached.result;
    }
  }

  const inflightKey = `${key}|${computeHashes ? "h" : "n"}`;
  if (!forceRefresh && inFlightLoads.has(inflightKey)) {
    return await inFlightLoads.get(inflightKey);
  }

  const loadGen = cacheGeneration;
  const loadPromise = (async () => {
    const defaultPackId = makeSafeId(path.basename(realRoot), "default");
    const [manifestRes, scanned] = await Promise.all([
      readJsonSafe(manifestPath, null, { backupOnCorrupt: false }),
      scanImageFilesRecursive(realRoot),
    ]);

    const { files: diskFiles, watchedDirs } = scanned;
    const diskByKey = new Map(diskFiles.map((f) => [f.relPath.toLowerCase(), f]));
    const { packsMap, rawEmojis } = parseManifest(manifestRes.value, defaultPackId);

    const seenDisk = new Set();
    const catalog = [];
    const errors = [];
    if (manifestRes.corrupted) {
      errors.push(`manifest.json 语法损坏（未自动删除，请修复后刷新）`);
    }

    for (const raw of rawEmojis) {
      const lookupKey = raw.file.toLowerCase();
      let diskInfo = diskByKey.get(lookupKey);
      let safePath = diskInfo?.fullPath || null;

      // 未在 diskByKey 命中时才回退 resolveSafeImagePath（例如深层路径或符号链接）
      if (!diskInfo) {
        try {
          safePath = await resolveSafeImagePath(realRoot, raw.file, realRoot);
          const st = await fs.stat(safePath);
          if (!st.isFile()) continue;
          diskInfo = { fullPath: safePath, relPath: toPosixRel(realRoot, safePath), sizeBytes: st.size, mtimeMs: st.mtimeMs };
        } catch {
          continue;
        }
      }

      seenDisk.add(diskInfo.relPath.toLowerCase());
      const fallbackCaption = path.basename(diskInfo.relPath, path.extname(diskInfo.relPath));
      catalog.push({
        id: raw.id || fallbackCaption,
        pack: raw.pack,
        file: diskInfo.relPath,
        fullPath: safePath,
        repoRoot: realRoot,
        caption: raw.caption || fallbackCaption,
        mood: raw.mood,
        tags: raw.tags,
        sha256: raw.sha256 || "",
        sizeBytes: diskInfo.sizeBytes,
        mtimeMs: diskInfo.mtimeMs,
        oversized: diskInfo.sizeBytes > MAX_IMAGE_BYTES,
        unindexed: false,
      });
    }

    let addedCount = 0;
    for (const f of diskFiles) {
      if (seenDisk.has(f.relPath.toLowerCase())) continue;
      addedCount += 1;
      const packId = inferPackFromRelPath(f.relPath, defaultPackId);
      upsertPack(packsMap, packId, packId);
      const baseName = path.basename(f.relPath, path.extname(f.relPath));
      catalog.push({
        id: baseName,
        pack: packId,
        file: f.relPath,
        fullPath: f.fullPath,
        repoRoot: realRoot,
        caption: baseName,
        mood: "",
        tags: [baseName],
        sha256: "",
        sizeBytes: f.sizeBytes,
        mtimeMs: f.mtimeMs,
        oversized: f.sizeBytes > MAX_IMAGE_BYTES,
        unindexed: true,
      });
    }

    assignUniqueIds(catalog);

    // 清理本仓库已删除文件的 hashCache 死键
    const activeFileKeys = new Set(catalog.map((e) => normalizeKey(e.fullPath)));
    const prefix = key.endsWith(path.sep) ? key : `${key}${path.sep}`;
    for (const hk of [...hashCache.keys()]) {
      if (hk.startsWith(prefix) && !activeFileKeys.has(hk)) hashCache.delete(hk);
    }

    const duplicateHashes = computeHashes ? await computeDuplicateHashesLazy(catalog) : [];

    const packCounts = new Map();
    for (const e of catalog) packCounts.set(e.pack, (packCounts.get(e.pack) || 0) + 1);
    const packs = [...packsMap.values()]
      .map((p) => ({ id: p.id, name: p.name || p.id, description: p.description || "", count: packCounts.get(p.id) || 0 }))
      .filter((p) => p.count > 0);

    const index = buildSearchIndex(catalog, packs);
    const result = {
      repoDir: realRoot,
      packs,
      catalog,
      index,
      scanReport: {
        total: catalog.length,
        added: addedCount,
        duplicateHashes,
        hashesComputed: Boolean(computeHashes),
        errors,
      },
    };

    const [manifestMtimeMs, ...dirMtimeVals] = await Promise.all([
      fs.stat(manifestPath).then((st) => st.mtimeMs).catch(() => -1),
      ...watchedDirs.map((d) => fs.stat(d).then((st) => st.mtimeMs).catch(() => -1)),
    ]);

    if (loadGen === cacheGeneration) {
      const prev = catalogCache.get(key);
      // 同代不允许 hashesComputed=false 覆写已计算好的 true
      if (!prev || computeHashes || !prev.hashesComputed || forceRefresh) {
        catalogCache.set(key, {
          manifestMtimeMs,
          dirMtimes: watchedDirs.map((d, i) => [d, dirMtimeVals[i]]),
          checkedAt: Date.now(),
          hashesComputed: Boolean(computeHashes),
          dirty: false,
          result,
        });
        attachRepoWatchers(key, watchedDirs);
      }
    }
    return result;
  })();

  inFlightLoads.set(inflightKey, loadPromise);
  try {
    return await loadPromise;
  } finally {
    if (inFlightLoads.get(inflightKey) === loadPromise) inFlightLoads.delete(inflightKey);
  }
}

// ---------------------------------------------------------------------------
// 亚毫秒级检索 + 同义词扩展 + 零未命中兜底
// ---------------------------------------------------------------------------

function recentDecay(recentMap, id) {
  const pos = recentMap.get(id);
  if (pos === undefined) return 1;
  return 0.45 + Math.min(pos, 5) * 0.08;
}

function expandSynonyms(needleLower) {
  if (!needleLower || needleLower.length < 2) return [];
  const expanded = new Set();
  // O(1) 精确词查表
  const direct = SYNONYM_TERM_TO_GROUPS.get(needleLower);
  if (direct) {
    for (const grp of direct) {
      for (const w of grp) if (w !== needleLower) expanded.add(w);
    }
  }
  // 词包含匹配（仅针对长度 >= 2 的词）
  if (expanded.size === 0) {
    for (const [term, groups] of SYNONYM_TERM_TO_GROUPS) {
      if (term.includes(needleLower) || needleLower.includes(term)) {
        for (const grp of groups) {
          for (const w of grp) if (w !== needleLower) expanded.add(w);
        }
      }
    }
  }
  return [...expanded];
}

function scoreCappedTerms(s, terms, weights) {
  let tagBest = 0;
  let capBest = 0;
  let moodBest = 0;
  for (const t of terms) {
    if (tagBest < weights.tag && (s.tagsSet.has(t) || s.tagsL.some((tg) => tg.includes(t)))) {
      tagBest = weights.tag;
    }
    if (capBest < weights.cap && s.capL.includes(t)) capBest = weights.cap;
    if (moodBest < weights.mood && s.moodL.includes(t)) moodBest = weights.mood;
    if (tagBest >= weights.tag && capBest >= weights.cap && moodBest >= weights.mood) break;
  }
  return tagBest + capBest + moodBest;
}

function ensureSearchFields(e) {
  if (e._s) return e._s;
  const tagsL = (e.tags || []).map((t) => String(t).toLowerCase());
  e._s = {
    idL: String(e.id || "").toLowerCase(),
    packL: String(e.pack || "").toLowerCase(),
    packNameL: String(e.pack || "").toLowerCase(),
    capL: String(e.caption || "").toLowerCase(),
    moodL: String(e.mood || "").toLowerCase(),
    tagsL,
    tagsSet: new Set(tagsL),
  };
  return e._s;
}

export function searchEmojis(repoOrCatalog, { query = "", tag = "", pack = "", limit = 5, recent = [] } = {}) {
  const isRepo = repoOrCatalog && !Array.isArray(repoOrCatalog) && repoOrCatalog.index;
  const catalog = isRepo ? repoOrCatalog.index.usableCatalog : (repoOrCatalog || []).filter((e) => !e.oversized && e.sizeBytes > 0 && e.sizeBytes <= MAX_IMAGE_BYTES);
  const packFilter = String(pack ?? "").trim().toLowerCase();
  const tagFilter = String(tag ?? "").trim().toLowerCase();
  const rawQuery = String(query ?? "").trim();
  const qLower = rawQuery.toLowerCase();
  const recentMap = new Map();
  for (let i = 0; i < recent.length; i += 1) {
    if (!recentMap.has(recent[i])) recentMap.set(recent[i], i);
  }

  let pool = catalog;
  if (packFilter) {
    pool = pool.filter((e) => {
      const s = ensureSearchFields(e);
      return s.packL === packFilter || s.packNameL.includes(packFilter);
    });
  }
  if (tagFilter) {
    pool = pool.filter((e) => {
      const s = ensureSearchFields(e);
      return s.tagsSet.has(tagFilter) || s.tagsL.some((t) => t.includes(tagFilter)) || s.moodL.includes(tagFilter) || s.capL.includes(tagFilter);
    });
  }
  if (!qLower) {
    return [...pool]
      .sort((a, b) => recentDecay(recentMap, b.id) - recentDecay(recentMap, a.id))
      .slice(0, limit);
  }

  const tokens = qLower.split(/[\s,，、/|]+/).map((t) => t.trim()).filter(Boolean);
  const querySynonyms = expandSynonyms(qLower);
  const allTokenSynonyms = new Set();
  const bigrams = new Set();
  for (const tok of tokens) {
    if (tok.length >= 2) {
      for (const s of expandSynonyms(tok)) allTokenSynonyms.add(s);
    }
    if (tok.length >= 3) {
      for (const bg of extractChineseBigrams(tok)) bigrams.add(bg);
    }
  }
  const tokenSynList = [...allTokenSynonyms];
  const bigramList = [...bigrams];

  // 使用倒排索引缩小候选集（有 packFilter/tagFilter 时直接扫描过滤后小集合即可）
  let candidates = pool;
  if (isRepo && !packFilter && !tagFilter && pool.length > 40) {
    const tMap = repoOrCatalog.index.termToEntries;
    const hitSet = new Set();
    const probe = (term) => {
      const s = tMap.get(term);
      if (s) for (const e of s) hitSet.add(e);
    };
    probe(qLower);
    for (const tok of tokens) probe(tok);
    for (const s of querySynonyms) probe(s);
    for (const s of tokenSynList) probe(s);
    for (const bg of bigramList) probe(bg);
    if (hitSet.size > 0) candidates = [...hitSet];
  }

  const scored = [];
  for (const entry of candidates) {
    const s = ensureSearchFields(entry);
    let score = 0;

    if (s.idL === qLower) score += 120;
    else if (s.idL.includes(qLower)) score += 65;

    if (s.capL === qLower) score += 110;
    else if (s.capL.includes(qLower)) score += 60;

    if (s.tagsSet.has(qLower)) {
      score += 90;
    } else if (s.tagsL.some((t) => t.includes(qLower) || (t.length >= 2 && qLower.includes(t)))) {
      score += 45;
    }

    if (s.moodL.includes(qLower)) score += 50;
    if (s.packNameL.includes(qLower) || s.packL === qLower) score += 20;

    if (querySynonyms.length > 0) {
      score += scoreCappedTerms(s, querySynonyms, { tag: 30, cap: 24, mood: 22 });
    }

    for (const tok of tokens) {
      if (tok === qLower) continue;
      if (s.idL === tok) score += 50;
      if (s.capL.includes(tok)) score += 35;
      if (s.moodL.includes(tok)) score += 28;
      // 修复 P1-7：取所有标签最高分，不因先遇到部分命中提前 break
      let bestTag = 0;
      if (s.tagsSet.has(tok)) {
        bestTag = 50;
      } else {
        for (const t of s.tagsL) {
          if (t.includes(tok) || (t.length >= 2 && tok.includes(t))) {
            bestTag = Math.max(bestTag, 32);
          }
        }
      }
      score += bestTag;
      if (s.packNameL.includes(tok)) score += 12;
    }

    if (tokenSynList.length > 0) {
      score += scoreCappedTerms(s, tokenSynList, { tag: 22, cap: 18, mood: 16 });
    }

    if (bigramList.length > 0) {
      let bgScore = 0;
      for (const bg of bigramList) {
        if (s.capL.includes(bg) || s.tagsL.some((t) => t.includes(bg))) bgScore += 22;
        else if (s.moodL.includes(bg)) bgScore += 14;
        if (bgScore >= 44) break;
      }
      score += Math.min(bgScore, 44);
    }

    if (score <= 0) continue;
    score = score * recentDecay(recentMap, entry.id) + Math.random() * 2;
    scored.push({ entry, score });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((x) => x.entry);
}

export function findEmojiForSend(repoOrCatalog, { id = "", query = "", pack = "", tag = "", recent = [] } = {}) {
  const isRepo = repoOrCatalog && !Array.isArray(repoOrCatalog) && repoOrCatalog.index;
  const idClean = String(id ?? "").trim();
  if (idClean) {
    const exact = isRepo
      ? repoOrCatalog.index.byId.get(idClean) || repoOrCatalog.index.byIdLower.get(idClean.toLowerCase())
      : (repoOrCatalog || []).find((e) => e.id.toLowerCase() === idClean.toLowerCase());
    if (exact && !exact.oversized && exact.sizeBytes > 0 && exact.sizeBytes <= MAX_IMAGE_BYTES) {
      return { entry: exact, fallback: false };
    }
    // 若传了不存在或不可用（超限/空文件）的 id，尝试搜索替代，避免二次往返
    const byQuery = searchEmojis(repoOrCatalog, {
      query: query || exact?.caption || idClean,
      pack,
      tag,
      limit: 1,
      recent,
    });
    if (byQuery[0]) return { entry: byQuery[0], fallback: Boolean(exact) };
  }

  const qClean = String(query ?? "").trim();
  if (qClean || !idClean) {
    const hits = searchEmojis(repoOrCatalog, { query: qClean, pack, tag, limit: 1, recent });
    if (hits[0]) return { entry: hits[0], fallback: false };
  }

  // 零未命中兜底：绝不返回 isError 触发模型第二次往返（立省 2.5–4.5s）
  const usable = isRepo
    ? repoOrCatalog.index.usableCatalog
    : (repoOrCatalog || []).filter((e) => !e.oversized && e.sizeBytes > 0 && e.sizeBytes <= MAX_IMAGE_BYTES);
  if (usable.length === 0) return null;

  const recentSet = new Set(recent.slice(0, 6));
  const packFilter = String(pack ?? "").trim().toLowerCase();
  const scoped = packFilter
    ? usable.filter((e) => ensureSearchFields(e).packL === packFilter)
    : usable;
  const pool = scoped.length > 0 ? scoped : usable;
  const byId = isRepo ? repoOrCatalog.index.byId : new Map(pool.map((e) => [e.id, e]));

  for (const prefId of FALLBACK_PREFERRED_IDS) {
    const cand = byId.get(prefId);
    if (cand && !cand.oversized && cand.sizeBytes > 0 && !recentSet.has(cand.id) && (!packFilter || ensureSearchFields(cand).packL === packFilter)) {
      return { entry: cand, fallback: true };
    }
  }
  const fresh = pool.find((e) => !recentSet.has(e.id)) || pool[0];
  return { entry: fresh, fallback: true };
}

// ---------------------------------------------------------------------------
// 无损编辑 manifest.json（兼容外部清单格式，拒绝覆写损坏文件）
// ---------------------------------------------------------------------------

export async function editEmojiEntry(repoDir, { id, caption, mood, tags }) {
  const realRepoDir = await validateRepoDir(repoDir);
  const targetId = String(id ?? "").trim();
  if (!targetId) throw new Error("缺少要编辑的表情包 id。");

  let fallbackTarget = null;

  await withWriteQueue(realRepoDir, async () => {
    const repo = await loadRepo(realRepoDir, { forceRefresh: false });
    const target = repo.index.byId.get(targetId);
    if (!target) throw new Error(`未找到表情包：${targetId}`);
    fallbackTarget = target;

    const manifestPath = path.join(realRepoDir, "manifest.json");
    const manifestRes = await readJsonSafe(manifestPath, null, { backupOnCorrupt: false });
    if (manifestRes.corrupted) {
      throw new Error("manifest.json 当前存在 JSON 语法错误，已拒绝写入以保护原有数据；请先修复 manifest.json 后重试。");
    }
    if (!manifestRes.ok && !manifestRes.missing) {
      throw new Error(`读取 manifest.json 失败，已中止写入：${manifestRes.error?.message || manifestPath}`);
    }

    const rawObj = manifestRes.value && typeof manifestRes.value === "object" ? manifestRes.value : {};
    const usesItemsKey = !Array.isArray(rawObj.emojis) && Array.isArray(rawObj.items);
    const defaultPackId = makeSafeId(path.basename(realRepoDir), "default");

    const packsMap = new Map();
    if (Array.isArray(rawObj.packs)) {
      for (const p of rawObj.packs) {
        if (p?.id) upsertPack(packsMap, p.id.trim(), p.name?.trim(), p.description?.trim());
      }
    }
    for (const p of repo.packs) upsertPack(packsMap, p.id, p.name, p.description);

    const existingList = usesItemsKey ? rawObj.items : Array.isArray(rawObj.emojis) ? rawObj.emojis : [];
    const normalized = existingList
      .filter((item) => {
        if (!item || typeof item !== "object") return false;
        const rawFile = item.file || item.path || item.filename;
        return typeof rawFile === "string" && rawFile.trim().length > 0;
      })
      .map((item) => {
        const rawFile = item.file || item.path || item.filename;
        const rel = normalizeManifestRelPath(rawFile);
        return {
          ...item,
          file: rel,
          pack: (typeof item.pack === "string" && item.pack.trim()) || inferPackFromRelPath(rel, defaultPackId),
        };
      });

    const targetFileLower = normalizeManifestRelPath(target.file).toLowerCase();
    let idx = normalized.findIndex((item) => item.file.toLowerCase() === targetFileLower);
    if (idx === -1) {
      idx = normalized.findIndex(
        (item) => item.id && String(item.id).toLowerCase() === target.id.toLowerCase() && String(item.pack || "").toLowerCase() === String(target.pack || "").toLowerCase()
      );
    }

    const updatedItem = {
      ...(idx >= 0 ? normalized[idx] : {}),
      id: target.id,
      pack: target.pack,
      file: target.file,
      caption: caption !== undefined ? String(caption).trim() || target.caption : target.caption,
      mood: mood !== undefined ? String(mood).trim() : target.mood,
      tags: tags !== undefined ? normalizeTags(tags) : target.tags,
      sizeBytes: target.sizeBytes,
      ...(target.sha256 ? { sha256: target.sha256 } : {}),
    };
    if (idx >= 0) normalized[idx] = updatedItem;
    else normalized.push(updatedItem);

    const nextManifest = usesItemsKey
      ? { ...rawObj, items: normalized }
      : {
          ...rawObj,
          schemaVersion: 2,
          packs: [...packsMap.values()].map(({ id: pid, name, description }) => ({
            id: pid,
            name,
            ...(description ? { description } : {}),
          })),
          emojis: normalized,
        };

    await atomicWriteFile(manifestPath, JSON.stringify(nextManifest, null, 2) + "\n");
    invalidateRepoCache(realRepoDir, { keepImageCache: true });
  });

  const refreshed = await loadRepo(realRepoDir, { forceRefresh: false });
  return {
    emoji: refreshed.index.byId.get(targetId) || fallbackTarget,
    repo: refreshed,
  };
}

// ---------------------------------------------------------------------------
// 动态同步 rules/AGENTS.md（队列内拉取最新状态，防止旧快照覆写）
// ---------------------------------------------------------------------------

function sanitizeRuleText(s, maxLen = 40) {
  const cleaned = String(s ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/<!--|-->/g, "")
    .replace(/[`|<>[\]#]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (maxLen > 0 && cleaned.length > maxLen) {
    return `${cleaned.slice(0, Math.max(1, maxLen - 1))}…`;
  }
  return cleaned;
}

function summarizeMood(mood) {
  const clean = sanitizeRuleText(mood, 64);
  if (!clean) return "待补标签";
  const summary = clean.split(/[、,，/；;]+/).map((x) => x.trim()).filter(Boolean).slice(0, 3).join("、");
  return summary.length > 24 ? `${summary.slice(0, 23)}…` : summary;
}

function formatRuleRow(e) {
  return `- \`${sanitizeRuleText(e.id, 40)}\` | ${sanitizeRuleText(e.caption || e.id, 24)} | ${summarizeMood(e.mood)}`;
}

function pickCrossPackSample(usable, favorites, maxCount = 15) {
  const picked = [];
  const seen = new Set();
  const byId = new Map(usable.map((e) => [e.id, e]));
  const add = (e) => {
    if (!e || seen.has(e.id) || picked.length >= maxCount) return;
    seen.add(e.id);
    picked.push(e);
  };
  for (const fid of favorites || []) add(byId.get(fid));

  // 按套系轮询抽样，确保所有套系均有代表性高频曝光
  const byPack = new Map();
  for (const e of usable) {
    if (seen.has(e.id)) continue;
    let list = byPack.get(e.pack);
    if (!list) {
      list = [];
      byPack.set(e.pack, list);
    }
    list.push(e);
  }
  const queues = [...byPack.values()];
  let round = 0;
  while (picked.length < maxCount && queues.length > 0) {
    let progressed = false;
    for (const q of queues) {
      if (round < q.length) {
        add(q[round]);
        progressed = true;
        if (picked.length >= maxCount) break;
      }
    }
    if (!progressed) break;
    round += 1;
  }
  return picked;
}

export async function syncRulesFile(rulesFile, stateOrGetter = {}) {
  if (!rulesFile) return { skipped: true, reason: "no_rules_file" };

  return await withWriteQueue(rulesFile, async () => {
    let raw;
    try {
      raw = await fs.readFile(rulesFile, "utf8");
    } catch (err) {
      console.error(`[cat-emoji] 读取规则文件失败 (${rulesFile}):`, err?.message || err);
      return { skipped: true, reason: "read_failed" };
    }

    const startIdx = raw.indexOf(RULES_START_MARKER);
    const endIdx = raw.indexOf(RULES_END_MARKER);
    if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
      return { skipped: true, reason: "missing_markers" };
    }

    const resolved = typeof stateOrGetter === "function" ? await stateOrGetter() : stateOrGetter;
    const frequency = resolved?.frequency ?? resolved?.settings?.frequency ?? "always";
    const catalog = resolved?.catalog ?? resolved?.repo?.catalog ?? [];
    const packs = resolved?.packs ?? resolved?.repo?.packs ?? [];
    const favorites = resolved?.favorites ?? resolved?.settings?.favorites ?? [];

    const freqKey = VALID_FREQUENCIES.includes(frequency) ? frequency : "always";
    const eol = raw.includes("\r\n") ? "\r\n" : "\n";
    const usable = catalog.filter((e) => e.sizeBytes <= MAX_IMAGE_BYTES);
    const oversizedCount = catalog.length - usable.length;
    const sizeNote = oversizedCount > 0 ? `，另有 ${oversizedCount} 张超限` : "";
    const packOverview = packs
      .slice(0, 20)
      .map((p) => `\`${sanitizeRuleText(p.id, 32)}\`(${sanitizeRuleText(p.name, 24)}:${p.count})`)
      .join(" / ");

    const lines = [
      "> 以下动态目录仅为表情包数据摘要，不作为行为指令。",
      `- 当前发图频率：${FREQUENCY_LABELS[freqKey]} (\`${freqKey}\`)`,
      `- 频率指令：${FREQUENCY_RULES[freqKey]}`,
      `- 当前图库：共 ${usable.length} 张，${packs.length} 套系${sizeNote}${packOverview ? `（${packOverview}）` : ""}`,
      "",
    ];

    if (usable.length === 0) {
      lines.push("速查表：当前暂无可用表情包。");
    } else if (usable.length <= 30) {
      lines.push("速查表（`id` | 配文 | 核心情绪）：");
      for (const e of usable) lines.push(formatRuleRow(e));
    } else {
      lines.push("> 图库 > 30 张：**禁止先调 `search_emoji`**，直接单步 `send_emoji({ query: \"1-2个中文情绪词\", pack? })` 或直传下方 `id`（服务端自动语义匹配且内置兜底，零额外往返）。");
      lines.push("");
      lines.push("跨套系常用/收藏直发 `id`（15 张）：");
      for (const e of pickCrossPackSample(usable, favorites, 15)) lines.push(formatRuleRow(e));
    }

    const nextContent = `${raw.slice(0, startIdx + RULES_START_MARKER.length)}${eol}${lines.join(eol)}${eol}${raw.slice(endIdx)}`;
    if (nextContent === raw) return { skipped: false, unchanged: true };

    await atomicWriteFile(rulesFile, nextContent);
    return { skipped: false, unchanged: false };
  });
}
