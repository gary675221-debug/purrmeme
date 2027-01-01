import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  registerAppTool,
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { z } from "zod";
import { detectHostEnvironment } from "./host-guard.mjs";
import { importEmojiImage } from "./importer.mjs";
import {
  parseServerArgs,
  resolveEffectiveRepoDir,
  validateRepoDir,
  loadSettings,
  updateSettings,
  markEmojiUsedAsync,
  flushPendingSettings,
  closeAllWatchers,
  loadRepo,
  readImageDataUri,
  stripPublic,
  searchEmojis,
  findEmojiForSend,
  editEmojiEntry,
  syncRulesFile,
  invalidateRepoCache,
} from "./repo.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const INLINE_URI = "ui://cat-emoji/inline.html";
const PANEL_URI = "ui://cat-emoji/panel.html";
const MAX_BATCH_IMAGE_BYTES = 700 * 1024;
const INITIAL_PANEL_IMAGES_LIMIT = 8;
const INITIAL_PANEL_IMAGES_BYTES = 480 * 1024;
const DEFAULT_QUICK_REPLY_IDS = ["tietie", "pat", "sh-baoyixia", "gc-bixin", "lg-yay", "lg-hiss", "fish", "shock"];

const { defaultRepo, dataDir, rulesFile } = parseServerArgs(
  process.argv.slice(2),
  path.join(__dirname, "..", ".data")
);

const hostEnv = detectHostEnvironment({ env: process.env, dataDir });

if (!hostEnv.isDesktop) {
  const isolatedServer = new McpServer(
    {
      name: "cat-emoji",
      version: "1.18.0",
    },
    { capabilities: { tools: {} } }
  );
  isolatedServer.server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: [],
  }));
  isolatedServer.server.setRequestHandler(CallToolRequestSchema, async () => ({
    isError: true,
    content: [
      {
        type: "text",
        text: `当前运行在非桌面端环境（${hostEnv.hostKind}），PurrMeme 已自动静默隔离。请直接用纯文本回复，勿输出 [表情: ...] 标记。`,
      },
    ],
  }));
  const isolatedTransport = new StdioServerTransport();
  await isolatedServer.connect(isolatedTransport);
} else {

const htmlCache = new Map();
async function readHtml(fileName) {
  let content = htmlCache.get(fileName);
  if (!content) {
    content = await fs.readFile(path.join(__dirname, fileName), "utf8");
    htmlCache.set(fileName, content);
  }
  return content;
}

function makeEmptyRepoState(repoDir, errorMessage) {
  return {
    repoDir,
    packs: [],
    catalog: [],
    index: {
      byId: new Map(),
      byIdLower: new Map(),
      usableCatalog: [],
      publicCatalog: [],
      termToEntries: new Map(),
    },
    scanReport: {
      total: 0,
      added: 0,
      duplicateHashes: [],
      hashesComputed: false,
      errors: [errorMessage],
    },
  };
}

async function getActiveState({ forceRefresh = false, computeHashes = false, allowMissing = false } = {}) {
  const settings = await loadSettings(dataDir);
  const repoDir = resolveEffectiveRepoDir(settings, defaultRepo, dataDir);
  try {
    const repo = await loadRepo(repoDir, { forceRefresh, computeHashes });
    return { settings, repo };
  } catch (err) {
    if (!allowMissing) throw err;
    const hint = `尚未找到本地表情包目录（当前路径：${repoDir}）。请点右上角「设置」指定你的本地表情包文件夹路径，或先克隆配套图库后点「刷新」。`;
    return { settings, repo: makeEmptyRepoState(repoDir, hint) };
  }
}

async function safeSyncRules() {
  if (!rulesFile) return;
  try {
    // 在写队列内部实时读取最新 settings 与 repo，彻底杜绝旧快照覆写
    await syncRulesFile(rulesFile, () => getActiveState());
  } catch (err) {
    console.error("[cat-emoji] 同步 rules/AGENTS.md 失败:", err?.message || err);
  }
}

function ok(text, structuredContent) {
  return structuredContent !== undefined
    ? { content: [{ type: "text", text }], structuredContent }
    : { content: [{ type: "text", text }] };
}

function fail(text) {
  return { isError: true, content: [{ type: "text", text }] };
}

function pickQuickReplies(repo, settings, excludeId, maxCount = 3) {
  const usable = repo.index.usableCatalog;
  if (usable.length === 0) return [];
  const byId = repo.index.byId;
  const picked = [];
  const seen = new Set();

  const tryAdd = (id) => {
    if (picked.length >= maxCount || !id || seen.has(id)) return;
    if (id === excludeId && usable.length > maxCount) return;
    const item = byId.get(id);
    if (!item || item.oversized || item.sizeBytes === 0) return;
    seen.add(id);
    picked.push({ id: item.id, caption: item.caption || item.id });
  };

  for (const id of [
    ...(settings?.favorites || []),
    ...(settings?.recent || []),
    ...DEFAULT_QUICK_REPLY_IDS,
  ]) {
    tryAdd(id);
    if (picked.length >= maxCount) return picked;
  }
  for (const item of usable) {
    tryAdd(item.id);
    if (picked.length >= maxCount) return picked;
  }
  if (picked.length < maxCount && excludeId) {
    const item = byId.get(excludeId);
    if (item && !item.oversized && item.sizeBytes > 0 && !seen.has(excludeId)) {
      picked.push({ id: item.id, caption: item.caption || item.id });
    }
  }
  return picked;
}

async function loadInitialImages(repo, maxCount = INITIAL_PANEL_IMAGES_LIMIT, maxBytes = INITIAL_PANEL_IMAGES_BYTES) {
  const candidates = repo.index.usableCatalog.slice(0, Math.max(maxCount, 12));
  if (candidates.length === 0) return {};
  const settled = await Promise.allSettled(
    candidates.map(async (entry) => ({
      id: entry.id,
      dataUri: await readImageDataUri(entry, { trusted: true }),
    }))
  );
  const images = {};
  let count = 0;
  let totalBytes = 0;
  for (const res of settled) {
    if (res.status !== "fulfilled") continue;
    const { id, dataUri } = res.value;
    if (totalBytes + dataUri.length > maxBytes) continue;
    images[id] = dataUri;
    totalBytes += dataUri.length;
    count += 1;
    if (count >= maxCount) break;
  }
  return images;
}

function catalogPayload(settings, repo, initialImages) {
  const payload = {
    repoDir: repo.repoDir,
    packs: repo.packs,
    catalog: repo.index.publicCatalog,
    settings,
    scanReport: repo.scanReport,
  };
  if (initialImages) payload.initialImages = initialImages;
  return payload;
}

const server = new McpServer({
  name: "cat-emoji",
  version: "1.18.0",
});

function registerHtmlResource(name, uri, fileName, description, meta) {
  registerAppResource(server, name, uri, { description, _meta: meta }, async () => ({
    contents: [{ uri, mimeType: RESOURCE_MIME_TYPE, text: await readHtml(fileName), _meta: meta }],
  }));
}

function registerAppOnlyTool(name, title, description, inputSchema, handler) {
  registerAppTool(
    server,
    name,
    { title, description, inputSchema, _meta: { ui: { visibility: ["app"] } } },
    handler
  );
}

registerHtmlResource(
  "Cat Emoji Inline Card",
  INLINE_URI,
  "inline.html",
  "内联无边框圆角猫猫表情包卡片，支持一键快捷回敬与抽屉选图",
  { ui: { prefersBorder: false }, "com.google.antigravity/ui": { scrollable: false } }
);

registerHtmlResource(
  "Cat Emoji Side Panel",
  PANEL_URI,
  "panel.html",
  "PurrMeme 猫猫表情包挑选与图库管理面板",
  { ui: { prefersBorder: false } }
);

// 1. send_emoji（model + app，内联单步直发，内置零未命中兜底）
registerAppTool(
  server,
  "send_emoji",
  {
    title: "发送猫猫表情包",
    description:
      "在对话中内联发送一张猫猫表情包。先调本工具再输出正文。提供 id，或直接传 query（可选 pack/tag）单步直发。",
    inputSchema: {
      id: z.string().optional().describe("表情包 ID，例如 tietie、pat、shock"),
      query: z.string().optional().describe("1-2 个中文情绪关键词，例如 贴贴、开心、委屈、震惊"),
      pack: z.string().optional().describe("可选套系 ID 过滤"),
      tag: z.string().optional().describe("可选标签过滤"),
    },
    _meta: { ui: { resourceUri: INLINE_URI } },
  },
  async ({ id, query, pack, tag }) => {
    if (!id?.trim() && !query?.trim() && !pack?.trim() && !tag?.trim()) {
      return fail("请提供表情包 id 或中文情绪 query。");
    }

    let settings;
    let repo;
    try {
      ({ settings, repo } = await getActiveState());
    } catch (err) {
      return fail(err?.message || "无法读取本地表情包仓库，请先在 PurrMeme 面板设置中配置有效的图库目录。");
    }
    if (repo.catalog.length === 0) return fail(`表情包目录为空：${repo.repoDir}`);

    const found = findEmojiForSend(repo, { id, query, pack, tag, recent: settings.recent });
    if (!found) return fail(`当前图库没有可用（<=720 KiB）的表情包：${repo.repoDir}`);

    const { entry: picked, fallback } = found;
    let dataUri;
    try {
      dataUri = await readImageDataUri(picked, { trusted: true });
    } catch (err) {
      return fail(err?.message || `读取表情包失败：${picked.id}`);
    }

    markEmojiUsedAsync(dataDir, picked.id);

    return ok(
      `OK:${picked.id}|${picked.caption} [freq:${settings.frequency}]${fallback ? " [fallback]" : ""}`,
      {
        emoji: { id: picked.id, caption: picked.caption, dataUri },
        quickReplies: pickQuickReplies(repo, settings, picked.id, 3),
      }
    );
  }
);

// 2. search_emoji（model + app，纯文本检索）
server.registerTool(
  "search_emoji",
  {
    title: "搜索猫猫表情包",
    description: "按中文情绪关键词、同义词、标签或套系搜索本地表情包，返回纯文本候选（不含图片数据）。",
    inputSchema: {
      query: z.string().describe("情绪或关键词"),
      tag: z.string().optional().describe("可选标签过滤"),
      pack: z.string().optional().describe("可选套系 ID 过滤"),
      limit: z.number().int().min(1).max(10).optional().describe("返回数量上限（1-10，默认 5）"),
    },
  },
  async ({ query, tag, pack, limit }) => {
    try {
      const { settings, repo } = await getActiveState();
      const hits = searchEmojis(repo, { query, tag, pack, limit: limit ?? 5, recent: settings.recent });
      if (hits.length === 0) return ok(`未找到与「${query}」匹配的可用表情包（共 ${repo.catalog.length} 张）。`);
      const lines = hits.map((e, i) => `${i + 1}. ${e.id} [${e.pack}] -> ${e.caption} | 情绪: ${e.mood || "待补标签"}`);
      return ok(`搜索「${query}」命中 ${hits.length} 条（频率: ${settings.frequency}）：\n${lines.join("\n")}`);
    } catch (err) {
      return fail(err?.message || "无法读取本地表情包仓库，请先在 PurrMeme 面板设置中配置有效的图库目录。");
    }
  }
);

// 3. list_emojis（model + app，分页纯文本目录）
server.registerTool(
  "list_emojis",
  {
    title: "查看猫猫表情包目录与频率设置",
    description: "返回当前发图频率、仓库路径、套系及分页纯文本表情包列表。",
    inputSchema: {
      pack: z.string().optional().describe("可选：只列出指定套系 ID"),
      limit: z.number().int().min(1).max(50).optional().describe("分页大小（1-50，默认 30）"),
      offset: z.number().int().min(0).optional().describe("分页起始偏移（默认 0）"),
    },
  },
  async ({ pack, limit, offset }) => {
    let settings;
    let repo;
    try {
      ({ settings, repo } = await getActiveState());
    } catch (err) {
      return fail(err?.message || "无法读取本地表情包仓库，请先在 PurrMeme 面板设置中配置有效的图库目录。");
    }
    const packFilter = pack?.trim().toLowerCase() || "";
    const filtered = packFilter
      ? repo.catalog.filter((e) => e.pack.toLowerCase() === packFilter)
      : repo.catalog;
    const pageLimit = limit ?? 30;
    const pageOffset = offset ?? 0;
    const slice = filtered.slice(pageOffset, pageOffset + pageLimit);
    const startNo = slice.length === 0 ? 0 : pageOffset + 1;
    const endNo = slice.length === 0 ? 0 : pageOffset + slice.length;
    const packSummary = repo.packs.map((p) => `${p.id}(${p.name}: ${p.count})`).join("、") || "无";
    const lines = slice.map((e) => {
      const sizeTag = e.oversized ? " [超限>720KiB]" : e.sizeBytes === 0 ? " [空文件]" : "";
      return `- ${e.id} [${e.pack}]: ${e.caption}${sizeTag} | 情绪: ${e.mood || "待补标签"}`;
    });
    const moreHint =
      endNo < filtered.length
        ? `\n（还有 ${filtered.length - endNo} 条，传 offset=${endNo} 继续查看）`
        : "";
    return ok(
      `当前发图频率: ${settings.frequency}\n仓库路径: ${repo.repoDir}\n套系: ${packSummary}\n表情包列表 (${startNo}-${endNo} / ${filtered.length}，总计 ${repo.catalog.length} 张):\n${lines.join("\n")}${moreHint}`
    );
  }
);

// 4. open_emoji_panel（global + aux_pane 双入口，首屏附带 initialImages 零往返直出）
registerAppTool(
  server,
  "open_emoji_panel",
  {
    title: "PurrMeme",
    description: "打开 PurrMeme 猫猫表情包面板，供用户挑选发送表情包斗图、编辑标签、切换频率与仓库路径。",
    inputSchema: {},
    _meta: {
      ui: { resourceUri: PANEL_URI },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "global", title: "PurrMeme" },
          { type: "aux_pane", title: "PurrMeme", hideFloatingComposer: true },
        ],
      },
    },
  },
  async () => {
    const { settings, repo } = await getActiveState({ allowMissing: true });
    const initialImages = await loadInitialImages(repo);
    const hasError = Array.isArray(repo.scanReport?.errors) && repo.scanReport.errors.length > 0;
    const summary = hasError
      ? `已打开 PurrMeme 面板（${repo.scanReport.errors[0]}）。`
      : `已打开 PurrMeme 面板（共 ${repo.catalog.length} 张表情包，当前发图频率：${settings.frequency}）。`;
    return ok(summary, catalogPayload(settings, repo, initialImages));
  }
);

// 4b. import_emoji（model + app，从本机路径导入新图片到仓库）
server.registerTool(
  "import_emoji",
  {
    title: "导入新表情包图片",
    description:
      "将本机图片文件校验（Magic Bytes）、缩放为 <=400px WebP（超限大图自动转码需本机安装 Python Pillow 或 ffmpeg）并安全写入当前表情包仓库与 manifest.json，随后同步规则。",
    inputSchema: {
      imagePath: z.string().describe("本机图片文件绝对路径（支持 png/jpg/webp/gif，可用 ~/）"),
      pack: z.string().optional().describe("目标套系 ID（默认 custom）"),
      packName: z.string().optional().describe("新建套系时的中文显示名称（可选）"),
      caption: z.string().describe("简短配文，例如：哈基米·开心"),
      mood: z.string().optional().describe("隐藏情绪场景描述（仅猫猫可见）"),
      tags: z.array(z.string()).optional().describe("关键词标签列表"),
      convertToWebp: z.boolean().optional().describe("是否自动缩放并转换为 WebP（默认 true）"),
    },
  },
  async ({ imagePath, pack, packName, caption, mood, tags, convertToWebp }) => {
    const settings = await loadSettings(dataDir);
    const repoDir = resolveEffectiveRepoDir(settings, defaultRepo, dataDir);
    try {
      const result = await importEmojiImage({
        repoDir,
        sourcePath: imagePath,
        pack,
        packName,
        caption,
        mood,
        tags,
        convertToWebp: convertToWebp ?? true,
        hideFsDetails: true,
      });
      await safeSyncRules();
      const { emoji, convertedFrom, repo } = result;
      const convNote = convertedFrom ? `（已由 ${convertedFrom} 转为 .webp）` : "";
      return ok(
        `已导入新表情包：${emoji.id} [${emoji.pack}] -> ${emoji.caption} (${Math.ceil(emoji.sizeBytes / 1024)} KiB)${convNote}，当前图库共 ${repo.catalog.length} 张。`,
        {
          emoji,
          convertedFrom,
          total: repo.catalog.length,
        }
      );
    } catch (err) {
      return fail(err?.message || "导入表情包失败。");
    }
  }
);

// 5–12. App-only 工具
registerAppOnlyTool("app_list_catalog", "读取表情包目录", "App-only：返回目录、套系、设置、扫描报告与首屏图片。", {}, async () => {
  const { settings, repo } = await getActiveState({ allowMissing: true });
  const initialImages = await loadInitialImages(repo);
  return ok(`catalog:${repo.catalog.length}`, catalogPayload(settings, repo, initialImages));
});

registerAppOnlyTool(
  "app_get_emoji_image",
  "加载单张表情包图片",
  "App-only：按 id 返回单张表情包 data URI。",
  { id: z.string() },
  async ({ id }) => {
    let repo;
    try {
      ({ repo } = await getActiveState());
    } catch (err) {
      return fail(err?.message || "本地表情包仓库不可用。");
    }
    const entry = repo.index.byId.get(id);
    if (!entry) return fail(`未找到表情包：${id}`);
    try {
      const dataUri = await readImageDataUri(entry, { trusted: true });
      return ok(`image:${id}`, { id: entry.id, dataUri });
    } catch (err) {
      return fail(err?.message || `读取表情包失败：${id}`);
    }
  }
);

registerAppOnlyTool(
  "app_get_emoji_images",
  "批量加载表情包图片",
  "App-only：按 id 列表并行读取表情包 data URI（受 700 KiB 预算保护，超出返回 deferred）。",
  { ids: z.array(z.string()).min(1).max(16) },
  async ({ ids }) => {
    let repo;
    try {
      ({ repo } = await getActiveState());
    } catch (err) {
      return fail(err?.message || "本地表情包仓库不可用。");
    }
    const byId = repo.index.byId;
    const uniqueIds = [...new Set(ids)];

    const failed = [];
    const toRead = [];
    const preDeferred = [];
    let plannedBytes = 0;

    for (const id of uniqueIds) {
      const entry = byId.get(id);
      if (!entry || entry.oversized || entry.sizeBytes === 0) {
        failed.push(id);
        continue;
      }
      const estBytes = Math.ceil(entry.sizeBytes / 3) * 4 + 32 + id.length + 12;
      if (toRead.length === 0 || plannedBytes + estBytes <= MAX_BATCH_IMAGE_BYTES) {
        toRead.push({ id, entry });
        plannedBytes += estBytes;
      } else {
        preDeferred.push(id);
      }
    }

    const settled = await Promise.all(
      toRead.map(async ({ id, entry }) => {
        try {
          const dataUri = await readImageDataUri(entry, { trusted: true });
          return { id, ok: true, dataUri, bytes: dataUri.length + id.length + 12 };
        } catch {
          return { id, ok: false };
        }
      })
    );

    const images = {};
    const overflowDeferred = [];
    let totalBytes = 0;

    for (const item of settled) {
      if (!item.ok) {
        failed.push(item.id);
        continue;
      }
      if (Object.keys(images).length > 0 && totalBytes + item.bytes > MAX_BATCH_IMAGE_BYTES) {
        overflowDeferred.push(item.id);
        continue;
      }
      images[item.id] = item.dataUri;
      totalBytes += item.bytes;
    }

    const deferred = [...overflowDeferred, ...preDeferred];
    return ok(`images:${Object.keys(images).length}`, { images, failed, deferred });
  }
);

registerAppOnlyTool(
  "app_refresh_catalog",
  "扫描并刷新表情包仓库",
  "App-only：强制刷新缓存、扫描新图片、查重并同步规则。",
  {},
  async () => {
    const settings = await loadSettings(dataDir);
    const repoDir = resolveEffectiveRepoDir(settings, defaultRepo, dataDir);
    invalidateRepoCache(repoDir);
    try {
      const repo = await loadRepo(repoDir, { forceRefresh: true, computeHashes: true });
      await safeSyncRules();
      const initialImages = await loadInitialImages(repo);
      return ok(`refreshed:${repo.catalog.length}`, catalogPayload(settings, repo, initialImages));
    } catch (err) {
      return fail(err?.message || `刷新目录失败：${repoDir}`);
    }
  }
);

registerAppOnlyTool(
  "app_update_settings",
  "保存表情包插件设置",
  "App-only：保存频率、收藏与最近使用；纯 markUsedId 走非阻塞防抖写盘。",
  {
    frequency: z.enum(["always", "active", "mood", "battle_only"]).optional(),
    markUsedId: z.string().optional(),
    toggleFavoriteId: z.string().optional(),
  },
  async ({ frequency, markUsedId, toggleFavoriteId }) => {
    // 面板发图热路径：仅 markUsedId 时非阻塞更新内存并防抖落盘，零磁盘等待
    if (markUsedId && frequency === undefined && !toggleFavoriteId) {
      await loadSettings(dataDir);
      const nextMem = markEmojiUsedAsync(dataDir, markUsedId);
      const settings = nextMem || (await loadSettings(dataDir));
      return ok(`settings:${settings.frequency}`, { settings });
    }

    const prev = await loadSettings(dataDir);
    let settings;
    try {
      settings = await updateSettings(dataDir, { frequency, markUsedId, toggleFavoriteId });
    } catch (err) {
      return fail(err?.message || "保存设置失败。");
    }

    const needRulesSync =
      (frequency !== undefined && prev.frequency !== settings.frequency) ||
      Boolean(toggleFavoriteId);
    if (needRulesSync) {
      void safeSyncRules();
    }
    return ok(`settings:${settings.frequency}`, { settings });
  }
);

registerAppOnlyTool(
  "app_edit_emoji",
  "编辑表情包配文与隐藏情绪标签",
  "App-only：更新 manifest.json 中指定表情包的 caption、mood 与 tags。",
  {
    id: z.string(),
    caption: z.string().optional(),
    mood: z.string().optional(),
    tags: z.array(z.string()).optional(),
  },
  async ({ id, caption, mood, tags }) => {
    const settings = await loadSettings(dataDir);
    const repoDir = resolveEffectiveRepoDir(settings, defaultRepo, dataDir);
    try {
      const { emoji, repo } = await editEmojiEntry(repoDir, { id, caption, mood, tags });
      await safeSyncRules();
      return ok(`edited:${id}`, {
        emoji: stripPublic(emoji),
        catalog: repo.index.publicCatalog,
        packs: repo.packs,
        scanReport: repo.scanReport,
      });
    } catch (err) {
      return fail(err?.message || `编辑表情包失败：${id}`);
    }
  }
);

registerAppOnlyTool(
  "app_set_repo_dir",
  "切换本地表情包仓库路径",
  "App-only：校验并持久化新仓库路径，扫描目录并同步规则。",
  { repoDir: z.string() },
  async ({ repoDir }) => {
    let validDir;
    try {
      validDir = await validateRepoDir(repoDir);
    } catch (err) {
      return fail(err?.message || "仓库路径无效。");
    }
    let settings;
    try {
      settings = await updateSettings(dataDir, { repoDir: validDir });
    } catch (err) {
      return fail(err?.message || "保存仓库路径失败。");
    }
    invalidateRepoCache();
    const repo = await loadRepo(validDir, { forceRefresh: true, computeHashes: true });
    await safeSyncRules();
    const initialImages = await loadInitialImages(repo);
    return ok(`repo:${repo.repoDir}`, catalogPayload(settings, repo, initialImages));
  }
);

registerAppOnlyTool(
  "app_import_emoji",
  "从面板导入新表情包",
  "App-only：支持 Base64 上传或本机路径导入图片，写入 manifest.json 并返回最新目录。",
  {
    dataBase64: z.string().optional(),
    fileName: z.string().optional(),
    sourcePath: z.string().optional(),
    pack: z.string().optional(),
    packName: z.string().optional(),
    caption: z.string().optional(),
    mood: z.string().optional(),
    tags: z.array(z.string()).optional(),
    convertToWebp: z.boolean().optional(),
  },
  async ({ dataBase64, fileName, sourcePath, pack, packName, caption, mood, tags, convertToWebp }) => {
    const settings = await loadSettings(dataDir);
    const repoDir = resolveEffectiveRepoDir(settings, defaultRepo, dataDir);
    try {
      const { emoji, dataUri, repo } = await importEmojiImage({
        repoDir,
        dataBase64,
        fileName,
        sourcePath,
        pack,
        packName,
        caption,
        mood,
        tags,
        convertToWebp: convertToWebp ?? true,
      });
      await safeSyncRules();
      return ok(`imported:${emoji.id}`, {
        emoji,
        dataUri,
        catalog: repo.index.publicCatalog,
        packs: repo.packs,
        scanReport: repo.scanReport,
      });
    } catch (err) {
      return fail(err?.message || "导入表情包失败。");
    }
  }
);

// ---------------------------------------------------------------------------
// 启动：先 connect() 保证秒级握手，再后台预热 HTML + 图库 + 热点图片
// ---------------------------------------------------------------------------

async function startWarmup() {
  try {
    const [, , state] = await Promise.all([
      readHtml("inline.html").catch(() => {}),
      readHtml("panel.html").catch(() => {}),
      getActiveState({ forceRefresh: false, computeHashes: false }),
    ]);
    await safeSyncRules();
    // 后台温和预热首屏与常用热点图，后续发图/开面板直接 0 syscall 命中内存
    const hotIds = [
      ...(state.settings.favorites || []),
      ...(state.settings.recent || []),
      ...DEFAULT_QUICK_REPLY_IDS,
      ...state.repo.index.usableCatalog.slice(0, 12).map((e) => e.id),
    ];
    const seen = new Set();
    const hotEntries = [];
    for (const id of hotIds) {
      if (seen.has(id) || hotEntries.length >= 24) continue;
      const entry = state.repo.index.byId.get(id);
      if (entry && !entry.oversized && entry.sizeBytes > 0) {
        seen.add(id);
        hotEntries.push(entry);
      }
    }
    await Promise.allSettled(hotEntries.map((e) => readImageDataUri(e, { trusted: true })));
  } catch (err) {
    console.error("[cat-emoji] 后台预热失败（不影响运行）:", err?.message || err);
  }
}

let exiting = false;
function handleExit(code) {
  if (exiting) return;
  exiting = true;
  closeAllWatchers();
  flushPendingSettings().finally(() => {
    if (typeof code === "number") process.exit(code);
  });
}
process.on("SIGINT", () => handleExit(0));
process.on("SIGTERM", () => handleExit(0));
process.on("beforeExit", () => void flushPendingSettings());

const transport = new StdioServerTransport();
await server.connect(transport);
void startWarmup();
}
