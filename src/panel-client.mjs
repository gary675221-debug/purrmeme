import { App } from "@modelcontextprotocol/ext-apps";
import {
  isSafeImageDataUri,
  isAnimatedImageBytes,
  escapeHtml,
  formatEmojiToken,
  extractResultText,
  unwrapToolResult,
  applyHostContext,
  debounce,
  copyTextToClipboard,
  annotateCatalog,
  filterCatalog,
  renderMediaHtml,
  createImageLoader,
} from "./client-shared.mjs";

const app = new App({ name: "CatEmojiPanel", version: "1.18.0" }, {}, { autoResize: false });
const rootEl = document.getElementById("root");
const $ = (id) => document.getElementById(id);

const FALLBACK_DELAY_MS = 40;
const FREQ_OPTIONS = [
  { key: "always", label: "每轮都发" },
  { key: "active", label: "活跃" },
  { key: "mood", label: "看气氛" },
  { key: "battle_only", label: "仅斗图" },
];

const state = {
  repoDir: "",
  packs: [],
  catalog: [],
  byId: new Map(),
  cardElById: new Map(),
  settings: { frequency: "always", recent: [], favorites: [] },
  lastConfirmedFreq: "always",
  scanReport: null,
  pendingFavorites: new Set(),
  tab: "all",
  selectedPack: "",
  search: "",
  settingsOpen: false,
  editingId: null,
  lastFocusedBeforeEdit: null,
  importOpen: false,
  lastFocusedBeforeImport: null,
  importDraft: null,
  sending: false,
  refreshing: false,
  savingRepo: false,
  savingEdit: false,
  importing: false,
  hasLoadedOnce: false,
  fallbackInFlight: false,
  freqRequestSeq: 0,
  catalogReqSeq: 0,
  statusText: "",
  statusIsError: false,
  lastPacksSig: "",
};

let refs = null;
const getCaps = () => app.getHostCapabilities() || {};

const loader = createImageLoader(app, {
  maxImages: 220,
  rootMargin: "240px",
  batchSize: 12,
  maxConcurrent: 2,
  isActive: () => true,
  getItem: (id) => state.byId.get(id),
  onMediaUpdated: (id) => patchCardMedia(id),
});

function normalizeSettings(raw) {
  const validFreq = FREQ_OPTIONS.some((o) => o.key === raw?.frequency) ? raw.frequency : "always";
  return {
    frequency: validFreq,
    recent: Array.isArray(raw?.recent) ? raw.recent.map(String) : [],
    favorites: Array.isArray(raw?.favorites) ? raw.favorites.map(String) : [],
  };
}

function formatScanReport(report, fallbackTotal) {
  if (!report || typeof report !== "object") {
    return fallbackTotal > 0 ? `当前共 ${fallbackTotal} 张表情包` : "暂无扫描记录";
  }
  const total = Number.isFinite(report.total) ? report.total : fallbackTotal;
  const added = Number.isFinite(report.added) ? report.added : 0;
  let dupesText;
  if (report.hashesComputed === false) {
    dupesText = "未查重（点刷新检测）";
  } else {
    const dupes = Array.isArray(report.duplicateHashes)
      ? report.duplicateHashes.reduce((s, g) => s + (Array.isArray(g?.ids) ? Math.max(0, g.ids.length - 1) : 1), 0)
      : 0;
    dupesText = `重复哈希 ${dupes} 张`;
  }
  const errCount = Array.isArray(report.errors) ? report.errors.length : 0;
  return `总计 ${total} 张 · 新增 ${added} 张 · ${dupesText}${errCount > 0 ? ` · 异常 ${errCount}` : ""}`;
}

function getDefaultStatusText() {
  return getCaps().message
    ? "点任意一张猫猫表情包即可直接发送斗图"
    : "全局图库管理视图：可管理收藏、频率与标签；点图可复制 [表情: 配文]";
}

function setStatus(text, isError = false) {
  state.statusText = text || "";
  state.statusIsError = Boolean(isError);
  if (!refs) return;
  refs.statusLine.textContent = state.statusText || getDefaultStatusText();
  refs.statusLine.classList.toggle("is-error", state.statusIsError);
}

function setEditStatus(text, isError = false) {
  if (!refs) return;
  refs.editStatus.textContent = text || "";
  refs.editStatus.hidden = !text;
  refs.editStatus.classList.toggle("is-error", Boolean(isError));
}

function setImportStatus(text, isError = false) {
  if (!refs) return;
  refs.importStatus.textContent = text || "";
  refs.importStatus.hidden = !text;
  refs.importStatus.classList.toggle("is-error", Boolean(isError));
}

function formatByteSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 1024) return `${bytes || 0} B`;
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

function syncCapabilities() {
  if (!refs) return;
  const caps = getCaps();
  const hasTools = Boolean(caps.serverTools);
  const hasMessage = Boolean(caps.message);
  refs.btnRefresh.disabled = !hasTools || state.refreshing;
  refs.btnImport.disabled = !hasTools || state.importing;
  refs.btnSaveRepo.disabled = !hasTools || state.savingRepo;
  refs.btnEditSave.disabled = !hasTools || state.savingEdit;
  refs.btnImportSubmit.disabled = !hasTools || state.importing;
  refs.noteInput.hidden = !hasMessage;
  if (!state.statusText) refs.statusLine.textContent = getDefaultStatusText();
  refs.freqRow.querySelectorAll("[data-freq]").forEach((btn) => { btn.disabled = !hasTools; });
}

function cardTitleFor(item) {
  const cap = item.caption || item.id;
  return getCaps().message ? `点击发送：${cap}` : `点击复制：[表情: ${cap}]`;
}

function patchCardMedia(id) {
  const card = state.cardElById.get(id);
  const item = state.byId.get(id);
  if (!card || !item) return;
  const slot = card.querySelector(".ce-media");
  if (!slot) return;
  const src = loader.images.get(id) || "";
  if (src) loader.unobserve(card);
  slot.innerHTML = renderMediaHtml(item, {
    src,
    failed: loader.failed.has(id),
    sending: state.sending,
    titleText: cardTitleFor(item),
  });
}

function renderSettingsDrawer() {
  if (!refs) return;
  refs.settingsDrawer.hidden = !state.settingsOpen;
  refs.btnSettings.classList.toggle("active", state.settingsOpen);
  refs.btnSettings.setAttribute("aria-expanded", String(state.settingsOpen));
  refs.scanReportText.textContent = formatScanReport(state.scanReport, state.catalog.length);
  if (document.activeElement !== refs.repoInput && !refs.repoInput.value) {
    refs.repoInput.value = state.repoDir;
  }
}

function renderTabs() {
  if (!refs) return;
  const recentCount = state.settings.recent.filter((id) => state.byId.has(id)).length;
  const favCount = state.settings.favorites.filter((id) => state.byId.has(id)).length;
  refs.tabAll.textContent = `全部 (${state.catalog.length})`;
  refs.tabRecent.textContent = `最近 (${recentCount})`;
  refs.tabFavorites.textContent = `收藏 (${favCount})`;
  refs.tabAll.classList.toggle("active", state.tab === "all");
  refs.tabRecent.classList.toggle("active", state.tab === "recent");
  refs.tabFavorites.classList.toggle("active", state.tab === "favorites");
}

function renderPacks() {
  if (!refs) return;
  if (state.packs.length <= 1) {
    state.selectedPack = "";
    refs.packsRow.hidden = true;
    if (state.lastPacksSig !== "") {
      refs.packsRow.innerHTML = "";
      state.lastPacksSig = "";
    }
    return;
  }
  refs.packsRow.hidden = false;
  if (state.selectedPack && !state.packs.some((p) => p.id === state.selectedPack)) {
    state.selectedPack = "";
  }
  const sig = `${state.selectedPack}|${state.packs.map((p) => `${p.id}:${p.name}:${p.count}`).join(",")}`;
  if (sig === state.lastPacksSig) return;
  state.lastPacksSig = sig;
  refs.packsRow.innerHTML = [
    `<button type="button" class="ce-pill${state.selectedPack === "" ? " active" : ""}" data-pack="">全部套系</button>`,
    ...state.packs.map((p) =>
      `<button type="button" class="ce-pill${state.selectedPack === p.id ? " active" : ""}" data-pack="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${p.count})</button>`
    ),
  ].join("");
}

function renderFreq() {
  if (!refs) return;
  refs.freqRow.querySelectorAll("[data-freq]").forEach((btn) => {
    const active = btn.getAttribute("data-freq") === state.settings.frequency;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-pressed", String(active));
  });
}

function renderGrid({ resetScroll = false } = {}) {
  if (!refs) return;
  const prevScroll = resetScroll ? 0 : refs.gridContainer.scrollTop;
  state.cardElById.clear();

  const items = filterCatalog(state.catalog, state.byId, {
    tab: state.tab,
    selectedPack: state.selectedPack,
    search: state.search,
    favorites: state.settings.favorites,
    recent: state.settings.recent,
  });

  if (items.length === 0) {
    const emptyMsg = !state.hasLoadedOnce
      ? "正在等待表情包目录…"
      : state.search.trim()
        ? "没有找到匹配的猫猫表情包"
        : state.tab === "favorites"
          ? "还没有收藏表情包，点卡片上的 ☆ 即可收藏"
          : state.tab === "recent"
            ? "还没有最近发送记录"
            : "当前仓库还没有表情包";
    refs.gridContainer.innerHTML = `<div class="empty-state">${escapeHtml(emptyMsg)}</div>`;
    return;
  }

  const favSet = new Set(state.settings.favorites);
  const cardsHtml = items
    .map((item) => {
      const isFav = favSet.has(item.id);
      const safeId = escapeHtml(item.id);
      const safeCap = escapeHtml(item.caption || item.id);
      const media = renderMediaHtml(item, {
        src: loader.images.get(item.id) || "",
        failed: loader.failed.has(item.id),
        sending: state.sending,
        titleText: cardTitleFor(item),
      });
      return `<article class="emoji-card" data-card-id="${safeId}"><div class="ce-media emoji-media">${media}</div><div class="emoji-footer"><div class="emoji-caption" title="${safeCap}">${safeCap}</div><div class="card-actions"><button type="button" class="card-btn fav-btn${isFav ? " active" : ""}" data-fav-id="${safeId}" aria-label="${isFav ? "取消收藏" : "收藏"}">${isFav ? "★" : "☆"}</button><button type="button" class="card-btn edit-btn" data-edit-id="${safeId}">编辑</button></div></div></article>`;
    })
    .join("");

  refs.gridContainer.innerHTML = `<div class="emoji-grid">${cardsHtml}</div>`;
  refs.gridContainer.scrollTop = prevScroll;

  refs.gridContainer.querySelectorAll(".emoji-card[data-card-id]").forEach((el) => {
    const id = el.getAttribute("data-card-id");
    if (id) state.cardElById.set(id, el);
  });

  loader.observeCards(refs.gridContainer, state.cardElById);
}

function applyCatalogPayload(sc, { clearImages = false, resetScroll = false } = {}) {
  if (!sc || typeof sc !== "object") return;
  state.hasLoadedOnce = true;
  if (typeof sc.repoDir === "string") state.repoDir = sc.repoDir;
  const { list, byId } = annotateCatalog(sc.catalog);
  state.catalog = list;
  state.byId = byId;
  state.packs = Array.isArray(sc.packs) ? sc.packs : [];
  if (sc.settings) {
    state.settings = normalizeSettings(sc.settings);
    state.lastConfirmedFreq = state.settings.frequency;
  }
  state.scanReport = sc.scanReport ?? null;

  loader.reset({ clearImages });
  loader.pruneToCatalog(byId);
  loader.hydrateImages(sc.initialImages);

  renderSettingsDrawer();
  renderTabs();
  renderPacks();
  renderFreq();
  renderGrid({ resetScroll });
  syncCapabilities();

  if (Array.isArray(sc.scanReport?.errors) && sc.scanReport.errors.length > 0) {
    if (state.catalog.length === 0 && !state.settingsOpen) {
      state.settingsOpen = true;
      if (refs?.repoInput) refs.repoInput.value = state.repoDir;
      renderSettingsDrawer();
    }
    setStatus(sc.scanReport.errors[0], true);
  }
}

async function handleSendEmoji(item) {
  if (state.sending) return;
  const caps = getCaps();
  const token = formatEmojiToken(item);
  if (!caps.message) {
    const copied = await copyTextToClipboard(token);
    setStatus(
      copied
        ? `已复制 ${token}，切回对话粘贴或在右侧面板直接发图`
        : "当前为左侧全局图库视图；请在对话右侧面板点图直接发送",
      false
    );
    return;
  }

  const note = refs.noteInput.value.trim();
  const text = note ? `${note}\n${token}` : token;

  state.sending = true;
  refs.gridContainer.querySelectorAll("[data-send-id]").forEach((b) => { b.disabled = true; });
  setStatus(`正在发送：${item.caption}`);

  try {
    const res = await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
    if (res?.isError) throw new Error(extractResultText(res, "宿主拒绝发送消息"));
    refs.noteInput.value = "";
    // 乐观更新 recent 并 fire-and-forget 写盘，不阻塞连发斗图
    state.settings.recent = [item.id, ...state.settings.recent.filter((x) => x !== item.id)].slice(0, 30);
    renderTabs();
    if (state.tab === "recent") renderGrid();
    setStatus(`已发送：${item.caption}`);
    if (caps.serverTools) {
      void app.callServerTool({ name: "app_update_settings", arguments: { markUsedId: item.id } }).catch(() => {});
    }
  } catch (err) {
    setStatus(`发送失败：${err?.message || "请重试"}`, true);
  } finally {
    state.sending = false;
    refs.gridContainer.querySelectorAll("[data-send-id]").forEach((b) => { b.disabled = false; });
  }
}

async function handleToggleFavorite(id) {
  if (!getCaps().serverTools || state.pendingFavorites.has(id)) return;
  state.pendingFavorites.add(id);
  try {
    const res = await app.callServerTool({ name: "app_update_settings", arguments: { toggleFavoriteId: id } });
    const sc = unwrapToolResult(res, "更新收藏失败");
    if (sc?.settings) {
      // 仅局部合并 favorites，避免覆盖并行修改的 frequency（修复 P1-8）
      state.settings.favorites = normalizeSettings(sc.settings).favorites;
      const isFav = state.settings.favorites.includes(id);
      renderTabs();
      if (state.tab === "favorites") {
        renderGrid();
      } else {
        const favBtn = state.cardElById.get(id)?.querySelector(".fav-btn");
        if (favBtn) {
          favBtn.classList.toggle("active", isFav);
          favBtn.textContent = isFav ? "★" : "☆";
          favBtn.setAttribute("aria-label", isFav ? "取消收藏" : "收藏");
        }
      }
    }
  } catch (err) {
    setStatus(`收藏失败：${err?.message || "请重试"}`, true);
  } finally {
    state.pendingFavorites.delete(id);
  }
}

async function handleFrequencyChange(freqKey) {
  if (!getCaps().serverTools) return;
  const seq = ++state.freqRequestSeq;
  state.settings.frequency = freqKey;
  renderFreq();
  const label = FREQ_OPTIONS.find((x) => x.key === freqKey)?.label || freqKey;
  try {
    const res = await app.callServerTool({ name: "app_update_settings", arguments: { frequency: freqKey } });
    if (seq !== state.freqRequestSeq) return;
    const sc = unwrapToolResult(res, "保存频率失败");
    const confirmed = normalizeSettings(sc?.settings).frequency;
    state.settings.frequency = confirmed;
    state.lastConfirmedFreq = confirmed;
    renderFreq();
    setStatus(`猫猫发图频率已切为：${label}`);
  } catch (err) {
    if (seq !== state.freqRequestSeq) return;
    state.settings.frequency = state.lastConfirmedFreq;
    renderFreq();
    setStatus(`保存频率失败：${err?.message || "请重试"}`, true);
  }
}

async function handleRefresh() {
  if (state.refreshing || !getCaps().serverTools) return;
  const seq = ++state.catalogReqSeq;
  state.refreshing = true;
  syncCapabilities();
  setStatus("正在扫描并查重本地表情包目录…");
  try {
    const res = await app.callServerTool({ name: "app_refresh_catalog", arguments: {} });
    if (seq !== state.catalogReqSeq) return;
    const sc = unwrapToolResult(res, "刷新目录失败");
    applyCatalogPayload(sc, { clearImages: true });
    setStatus(`已同步 ${state.catalog.length} 张表情包`);
  } catch (err) {
    if (seq === state.catalogReqSeq) setStatus(`刷新失败：${err?.message || "请重试"}`, true);
  } finally {
    state.refreshing = false;
    syncCapabilities();
  }
}

async function handleSaveRepoDir() {
  if (state.savingRepo || !getCaps().serverTools) return;
  const nextDir = refs.repoInput.value.trim();
  if (!nextDir) return setStatus("请输入有效的本地表情包目录路径", true);

  const seq = ++state.catalogReqSeq;
  state.savingRepo = true;
  syncCapabilities();
  setStatus("正在切换并扫描仓库目录…");
  try {
    const res = await app.callServerTool({ name: "app_set_repo_dir", arguments: { repoDir: nextDir } });
    if (seq !== state.catalogReqSeq) return;
    const sc = unwrapToolResult(res, "切换仓库路径失败");
    applyCatalogPayload(sc, { clearImages: true, resetScroll: true });
    refs.repoInput.value = state.repoDir;
    setStatus(`已切换仓库，共 ${state.catalog.length} 张表情包`);
  } catch (err) {
    if (seq === state.catalogReqSeq) setStatus(`切换仓库失败：${err?.message || "请检查路径"}`, true);
  } finally {
    state.savingRepo = false;
    syncCapabilities();
  }
}

function openEditModal(id) {
  const item = state.byId.get(id);
  if (!item || !refs) return;
  if (!refs.importModal.hidden) closeImportModal();
  state.lastFocusedBeforeEdit = document.activeElement;
  state.editingId = id;
  refs.editTitle.textContent = `编辑：${item.caption || item.id}`;
  refs.editCaption.value = item.caption || "";
  refs.editMood.value = item.mood || "";
  refs.editTags.value = Array.isArray(item.tags) ? item.tags.join(", ") : "";
  setEditStatus("");
  refs.editModal.hidden = false;
  refs.editCaption.focus();
}

function closeEditModal() {
  state.editingId = null;
  if (!refs) return;
  refs.editModal.hidden = true;
  setEditStatus("");
  const prev = state.lastFocusedBeforeEdit;
  state.lastFocusedBeforeEdit = null;
  if (prev?.focus && prev.isConnected) prev.focus();
}

async function handleSaveEdit() {
  if (state.savingEdit || !state.editingId || !getCaps().serverTools) return;
  const id = state.editingId;
  const caption = refs.editCaption.value.trim();
  const mood = refs.editMood.value.trim();
  const tags = refs.editTags.value.split(/[,，]/).map((t) => t.trim()).filter(Boolean);
  if (!caption) return setEditStatus("配文不能为空", true);

  state.savingEdit = true;
  syncCapabilities();
  setEditStatus("正在保存…");
  try {
    const res = await app.callServerTool({ name: "app_edit_emoji", arguments: { id, caption, mood, tags } });
    const sc = unwrapToolResult(res, "保存表情包信息失败");
    const { list, byId } = annotateCatalog(sc.catalog);
    state.catalog = list;
    state.byId = byId;
    if (Array.isArray(sc.packs)) state.packs = sc.packs;
    if (sc.scanReport) state.scanReport = sc.scanReport;
    renderSettingsDrawer();
    renderTabs();
    renderPacks();
    renderGrid();
    // 仅当仍在编辑同一条目时关窗（修复 P1-8）
    if (state.editingId === id) closeEditModal();
    setStatus(`已更新：${caption}`);
  } catch (err) {
    setEditStatus(`保存失败：${err?.message || "请重试"}`, true);
  } finally {
    state.savingEdit = false;
    syncCapabilities();
  }
}

async function fileToCompressedDraft(file) {
  const originalSize = file.size;
  const origName = file.name || "emoji.png";
  const isGif = file.type === "image/gif" || /\.gif$/i.test(origName);
  let isAnimated = isGif;
  if (!isAnimated && typeof file.slice === "function") {
    try {
      const headBuf = await file.slice(0, 65536).arrayBuffer();
      isAnimated = isAnimatedImageBytes(new Uint8Array(headBuf));
    } catch {
      // 读取文件头失败时按静态图继续处理
    }
  }
  const MAX_RAW_UPLOAD_BYTES = 15 * 1024 * 1024;
  const MAX_GIF_UPLOAD_BYTES = 720 * 1024;

  if (originalSize > MAX_RAW_UPLOAD_BYTES) {
    throw new Error(`图片文件过大（${(originalSize / (1024 * 1024)).toFixed(1)} MiB），请选择 ≤ 15 MiB 的图片`);
  }
  if (isAnimated && originalSize > MAX_GIF_UPLOAD_BYTES) {
    throw new Error(`动图（GIF/APNG/动态WebP）体积过大（${formatByteSize(originalSize)}），需 ≤ 720 KiB 才能导入`);
  }

  const readAsDataUrl = (blob) =>
    new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ""));
      reader.onerror = () => reject(new Error("读取图片文件失败"));
      reader.readAsDataURL(blob);
    });

  if (isAnimated) {
    const dataUrl = await readAsDataUrl(file);
    if (!isSafeImageDataUri(dataUrl)) {
      throw new Error("不支持的图片数据格式，仅支持 PNG、JPEG、WebP、GIF");
    }
    return {
      dataBase64: dataUrl,
      previewUrl: dataUrl,
      fileName: origName,
      infoText: `${origName} · ${isGif ? "GIF" : "动图"} ${formatByteSize(originalSize)}`,
    };
  }

  let bitmap = null;
  let imgEl = null;
  try {
    let width = 0;
    let height = 0;
    if (typeof createImageBitmap === "function") {
      bitmap = await createImageBitmap(file);
      width = bitmap.width;
      height = bitmap.height;
    } else {
      const rawUrl = await readAsDataUrl(file);
      imgEl = await new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => resolve(img);
        img.onerror = () => reject(new Error("图片解码失败"));
        img.src = rawUrl;
      });
      width = imgEl.naturalWidth || imgEl.width;
      height = imgEl.naturalHeight || imgEl.height;
    }

    const maxSide = 400;
    const scale = Math.min(1, maxSide / Math.max(width || 1, height || 1));
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("无法创建画布上下文");
    ctx.drawImage(bitmap || imgEl, 0, 0, targetW, targetH);

    let blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/webp", 0.82));
    let outExt = ".webp";
    if (!blob || blob.type !== "image/webp") {
      blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
      outExt = ".png";
    }
    if (!blob) throw new Error("画布导出图片失败");

    const dataUrl = await readAsDataUrl(blob);
    const stem = origName.replace(/\.[^.]+$/, "") || "emoji";
    const outName = `${stem}${outExt}`;
    return {
      dataBase64: dataUrl,
      previewUrl: dataUrl,
      fileName: outName,
      infoText: `${targetW}×${targetH} · ${formatByteSize(originalSize)} → ${formatByteSize(blob.size)}`,
    };
  } catch {
    const dataUrl = await readAsDataUrl(file);
    if (!isSafeImageDataUri(dataUrl)) {
      throw new Error("不支持的图片数据格式，仅支持 PNG、JPEG、WebP、GIF");
    }
    return {
      dataBase64: dataUrl,
      previewUrl: dataUrl,
      fileName: origName,
      infoText: `${origName} · ${formatByteSize(originalSize)}（原图）`,
    };
  } finally {
    if (bitmap && typeof bitmap.close === "function") bitmap.close();
  }
}

function renderImportPackOptions() {
  if (!refs?.importPack) return;
  const prev = refs.importPack.value;
  const options = [
    ...state.packs.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)} (${p.count})</option>`),
    `<option value="__new__">新建套系…</option>`,
  ];
  refs.importPack.innerHTML = options.join("");
  if (prev && (prev === "__new__" || state.packs.some((p) => p.id === prev))) {
    refs.importPack.value = prev;
  } else if (state.selectedPack && state.packs.some((p) => p.id === state.selectedPack)) {
    refs.importPack.value = state.selectedPack;
  } else if (state.packs.length > 0) {
    refs.importPack.value = state.packs[0].id;
  } else {
    refs.importPack.value = "__new__";
  }
  const isNew = refs.importPack.value === "__new__";
  refs.importNewPackBox.hidden = !isNew;
}

function clearImportDraft() {
  state.importDraft = null;
  if (!refs) return;
  refs.importFile.value = "";
  refs.importThumb.src = "";
  refs.importMeta.textContent = "";
  refs.importPreviewRow.hidden = true;
}

function openImportModal() {
  if (!refs) return;
  if (!refs.editModal.hidden) closeEditModal();
  state.lastFocusedBeforeImport = document.activeElement;
  state.importOpen = true;
  clearImportDraft();
  refs.importSourcePath.value = "";
  refs.importCaption.value = "";
  refs.importMood.value = "";
  refs.importTags.value = "";
  refs.importNewPackId.value = "";
  refs.importNewPackName.value = "";
  setImportStatus("");
  renderImportPackOptions();
  refs.importModal.hidden = false;
  refs.btnPickImportFile.focus();
}

function closeImportModal() {
  state.importOpen = false;
  state.importDraft = null;
  if (!refs) return;
  refs.importModal.hidden = true;
  setImportStatus("");
  const prev = state.lastFocusedBeforeImport;
  state.lastFocusedBeforeImport = null;
  if (prev?.focus && prev.isConnected) prev.focus();
}

async function handleImportFileSelected() {
  const file = refs.importFile.files?.[0];
  if (!file) return;
  setImportStatus("正在准备预览与压缩…");
  try {
    const draft = await fileToCompressedDraft(file);
    state.importDraft = draft;
    if (isSafeImageDataUri(draft.previewUrl)) {
      refs.importThumb.src = draft.previewUrl;
    } else {
      refs.importThumb.removeAttribute("src");
    }
    refs.importMeta.textContent = draft.infoText;
    refs.importPreviewRow.hidden = false;
    refs.importSourcePath.value = "";
    if (!refs.importCaption.value.trim()) {
      refs.importCaption.value = (file.name || "").replace(/\.[^.]+$/, "").trim();
    }
    setImportStatus("");
  } catch (err) {
    state.importDraft = null;
    refs.importPreviewRow.hidden = true;
    setImportStatus(`读取图片失败：${err?.message || "请重试"}`, true);
  }
}

async function handleSubmitImport() {
  if (state.importing || !getCaps().serverTools) return;
  const sourcePath = refs.importSourcePath.value.trim();
  const hasDraft = Boolean(state.importDraft?.dataBase64);
  if (!hasDraft && !sourcePath) {
    return setImportStatus("请先选择一张图片，或填写本机图片绝对路径", true);
  }

  const isNewPack = refs.importPack.value === "__new__";
  const pack = isNewPack ? refs.importNewPackId.value.trim() : refs.importPack.value;
  const packName = isNewPack ? refs.importNewPackName.value.trim() : undefined;
  if (isNewPack && !pack) {
    return setImportStatus("请填写新套系 ID（例如：my-cats）", true);
  }

  const caption = refs.importCaption.value.trim();
  const mood = refs.importMood.value.trim();
  const tags = refs.importTags.value.split(/[,，]/).map((t) => t.trim()).filter(Boolean);

  state.importing = true;
  syncCapabilities();
  setImportStatus("正在校验并写入仓库…");

  try {
    const args = {
      pack,
      ...(packName ? { packName } : {}),
      ...(caption ? { caption } : {}),
      ...(mood ? { mood } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      convertToWebp: true,
    };
    if (hasDraft) {
      args.dataBase64 = state.importDraft.dataBase64;
      args.fileName = state.importDraft.fileName;
    } else {
      args.sourcePath = sourcePath;
    }

    const res = await app.callServerTool({ name: "app_import_emoji", arguments: args });
    const sc = unwrapToolResult(res, "导入表情包失败");
    const { list, byId } = annotateCatalog(sc.catalog);
    state.catalog = list;
    state.byId = byId;
    if (Array.isArray(sc.packs)) state.packs = sc.packs;
    if (sc.scanReport) state.scanReport = sc.scanReport;
    if (sc.emoji?.id && sc.dataUri) {
      loader.setImage(sc.emoji.id, sc.dataUri);
    }
    if (sc.emoji?.pack) state.selectedPack = sc.emoji.pack;
    state.tab = "all";
    renderSettingsDrawer();
    renderTabs();
    renderPacks();
    renderGrid({ resetScroll: true });
    closeImportModal();
    setStatus(`已导入：${sc.emoji?.caption || sc.emoji?.id || "新表情包"}`);
  } catch (err) {
    setImportStatus(`导入失败：${err?.message || "请重试"}`, true);
  } finally {
    state.importing = false;
    syncCapabilities();
  }
}

async function fetchCatalogSilent({ force = false } = {}) {
  if ((!force && state.hasLoadedOnce) || state.fallbackInFlight || !getCaps().serverTools) return;
  const seq = ++state.catalogReqSeq;
  state.fallbackInFlight = true;
  try {
    const res = await app.callServerTool({ name: "app_list_catalog", arguments: {} });
    if (seq !== state.catalogReqSeq) return;
    if (!force && state.hasLoadedOnce) return;
    applyCatalogPayload(unwrapToolResult(res, "加载表情包目录失败"), { clearImages: false });
  } catch (err) {
    if (!state.hasLoadedOnce) setStatus(`加载目录失败：${err?.message || "请点刷新重试"}`, true);
  } finally {
    state.fallbackInFlight = false;
  }
}

function mountShell() {
  rootEl.innerHTML = `
    <div class="panel-shell">
      <header class="panel-header">
        <div class="title-row">
          <h1 class="panel-title">PurrMeme</h1>
          <div class="header-actions">
            <button type="button" class="ce-pill" id="btn-import">+ 导入</button>
            <button type="button" class="ce-pill" id="btn-refresh">刷新</button>
            <button type="button" class="ce-pill" id="btn-settings" aria-expanded="false">设置</button>
          </div>
        </div>
        <section class="settings-drawer" id="settings-drawer" hidden>
          <label class="field-label" for="repo-dir-input">本地表情包仓库路径</label>
          <div class="repo-row">
            <input id="repo-dir-input" class="ce-input" type="text" placeholder="例如：~/emoji 或 D:\emoji（绝对路径）" />
            <button type="button" class="ce-pill active" id="btn-save-repo">保存</button>
          </div>
          <div class="scan-report" id="scan-report-text">暂无扫描记录</div>
        </section>
        <input id="panel-search" class="ce-input" type="text" placeholder="搜索配文、情绪或标签…" />
        <div class="tabs-row" id="tabs-row">
          <button type="button" class="ce-pill active" data-tab="all" id="tab-all">全部 (0)</button>
          <button type="button" class="ce-pill" data-tab="recent" id="tab-recent">最近 (0)</button>
          <button type="button" class="ce-pill" data-tab="favorites" id="tab-favorites">收藏 (0)</button>
        </div>
        <div class="packs-row" id="packs-row" hidden></div>
        <div class="freq-section">
          <div class="field-label">猫猫发图频率</div>
          <div class="freq-row" id="freq-row">
            ${FREQ_OPTIONS.map((o) => `<button type="button" class="ce-pill" data-freq="${o.key}">${o.label}</button>`).join("")}
          </div>
        </div>
      </header>
      <main class="grid-scroll" id="grid-container">
        <div class="empty-state">正在等待表情包目录…</div>
      </main>
      <footer class="panel-footer">
        <input id="panel-note" class="ce-input" type="text" placeholder="附带一句话再点图发送（选填）" />
        <div class="status-line" id="panel-status">点任意一张猫猫表情包即可直接发送斗图</div>
      </footer>
    </div>
    <div class="edit-modal" id="edit-modal" hidden>
      <div class="edit-backdrop" id="edit-backdrop"></div>
      <div class="edit-dialog" role="dialog" aria-modal="true" aria-labelledby="edit-title">
        <div class="edit-title" id="edit-title">编辑表情包信息</div>
        <div class="edit-field"><label class="field-label" for="edit-caption">配文</label><input id="edit-caption" class="ce-input" type="text" placeholder="例如：贴贴！" /></div>
        <div class="edit-field"><label class="field-label" for="edit-mood">隐藏情绪标签（仅猫猫可见）</label><textarea id="edit-mood" class="ce-input edit-textarea" rows="3" placeholder="例如：亲昵喜爱、开心感谢、温柔撒娇"></textarea></div>
        <div class="edit-field"><label class="field-label" for="edit-tags">关键词标签（逗号分隔）</label><input id="edit-tags" class="ce-input" type="text" placeholder="贴贴, 开心, 喜欢" /></div>
        <div class="edit-status" id="edit-status" hidden></div>
        <div class="edit-actions">
          <button type="button" class="ce-pill" id="btn-edit-cancel">取消</button>
          <button type="button" class="ce-pill active" id="btn-edit-save">保存</button>
        </div>
      </div>
    </div>
    <div class="edit-modal" id="import-modal" hidden>
      <div class="edit-backdrop" id="import-backdrop"></div>
      <div class="edit-dialog import-dialog" role="dialog" aria-modal="true" aria-labelledby="import-title">
        <div class="edit-title" id="import-title">导入新表情包</div>
        <div class="edit-field">
          <label class="field-label">选择图片（自动缩放至 ≤400px WebP）</label>
          <div class="import-drop">
            <button type="button" class="ce-pill active" id="btn-pick-import-file">选择本地图片…</button>
            <input id="import-file" type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden />
          </div>
          <div class="import-preview-row" id="import-preview-row" hidden>
            <img id="import-thumb" class="import-thumb" alt="导入预览" />
            <div class="import-meta" id="import-meta"></div>
            <button type="button" class="ce-pill" id="btn-clear-import-file">清除</button>
          </div>
        </div>
        <div class="edit-field">
          <label class="field-label" for="import-source-path">或输入本机图片绝对路径</label>
          <input id="import-source-path" class="ce-input" type="text" placeholder="例如：~/Downloads/cat.png 或 D:\Images\cat.png" />
        </div>
        <div class="edit-field">
          <label class="field-label" for="import-pack">所属套系</label>
          <select id="import-pack" class="ce-input"></select>
          <div class="import-new-pack" id="import-new-pack-box" hidden>
            <input id="import-new-pack-id" class="ce-input" type="text" placeholder="新套系 ID，例如：my-cats" />
            <input id="import-new-pack-name" class="ce-input" type="text" placeholder="新套系名称，例如：我的猫猫" />
          </div>
        </div>
        <div class="edit-field">
          <label class="field-label" for="import-caption">配文</label>
          <input id="import-caption" class="ce-input" type="text" placeholder="例如：哈基米·开心" />
        </div>
        <div class="edit-field">
          <label class="field-label" for="import-mood">隐藏情绪标签（仅猫猫可见）</label>
          <input id="import-mood" class="ce-input" type="text" placeholder="例如：开心庆祝、元气比心" />
        </div>
        <div class="edit-field">
          <label class="field-label" for="import-tags">关键词标签（逗号分隔）</label>
          <input id="import-tags" class="ce-input" type="text" placeholder="开心, 比心, 可爱" />
        </div>
        <div class="edit-status" id="import-status" hidden></div>
        <div class="edit-actions">
          <button type="button" class="ce-pill" id="btn-import-cancel">取消</button>
          <button type="button" class="ce-pill active" id="btn-import-submit">导入</button>
        </div>
      </div>
    </div>`;

  refs = {
    btnImport: $("btn-import"),
    btnRefresh: $("btn-refresh"),
    btnSettings: $("btn-settings"),
    settingsDrawer: $("settings-drawer"),
    repoInput: $("repo-dir-input"),
    btnSaveRepo: $("btn-save-repo"),
    scanReportText: $("scan-report-text"),
    searchInput: $("panel-search"),
    tabsRow: $("tabs-row"),
    tabAll: $("tab-all"),
    tabRecent: $("tab-recent"),
    tabFavorites: $("tab-favorites"),
    packsRow: $("packs-row"),
    freqRow: $("freq-row"),
    gridContainer: $("grid-container"),
    noteInput: $("panel-note"),
    statusLine: $("panel-status"),
    editModal: $("edit-modal"),
    editBackdrop: $("edit-backdrop"),
    editTitle: $("edit-title"),
    editCaption: $("edit-caption"),
    editMood: $("edit-mood"),
    editTags: $("edit-tags"),
    editStatus: $("edit-status"),
    btnEditCancel: $("btn-edit-cancel"),
    btnEditSave: $("btn-edit-save"),
    importModal: $("import-modal"),
    importBackdrop: $("import-backdrop"),
    btnPickImportFile: $("btn-pick-import-file"),
    importFile: $("import-file"),
    importPreviewRow: $("import-preview-row"),
    importThumb: $("import-thumb"),
    importMeta: $("import-meta"),
    btnClearImportFile: $("btn-clear-import-file"),
    importSourcePath: $("import-source-path"),
    importPack: $("import-pack"),
    importNewPackBox: $("import-new-pack-box"),
    importNewPackId: $("import-new-pack-id"),
    importNewPackName: $("import-new-pack-name"),
    importCaption: $("import-caption"),
    importMood: $("import-mood"),
    importTags: $("import-tags"),
    importStatus: $("import-status"),
    btnImportCancel: $("btn-import-cancel"),
    btnImportSubmit: $("btn-import-submit"),
  };

  loader.initObserver(refs.gridContainer);

  refs.btnImport.addEventListener("click", openImportModal);
  refs.importBackdrop.addEventListener("click", closeImportModal);
  refs.btnImportCancel.addEventListener("click", closeImportModal);
  refs.btnPickImportFile.addEventListener("click", () => refs.importFile.click());
  refs.importFile.addEventListener("change", () => void handleImportFileSelected());
  refs.btnClearImportFile.addEventListener("click", clearImportDraft);
  refs.importSourcePath.addEventListener("input", () => {
    if (refs.importSourcePath.value.trim() && state.importDraft) clearImportDraft();
  });
  refs.importPack.addEventListener("change", () => {
    refs.importNewPackBox.hidden = refs.importPack.value !== "__new__";
  });
  refs.btnImportSubmit.addEventListener("click", () => void handleSubmitImport());
  refs.btnRefresh.addEventListener("click", () => void handleRefresh());
  refs.btnSettings.addEventListener("click", () => {
    state.settingsOpen = !state.settingsOpen;
    if (state.settingsOpen) refs.repoInput.value = state.repoDir;
    renderSettingsDrawer();
  });
  refs.btnSaveRepo.addEventListener("click", () => void handleSaveRepoDir());
  refs.repoInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); void handleSaveRepoDir(); }
  });

  const onSearchDebounced = debounce(() => renderGrid({ resetScroll: true }), 100);
  refs.searchInput.addEventListener("input", () => {
    state.search = refs.searchInput.value;
    onSearchDebounced();
  });

  refs.tabsRow.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-tab]");
    if (!btn) return;
    const next = btn.getAttribute("data-tab");
    if (next && next !== state.tab) {
      state.tab = next;
      renderTabs();
      renderGrid({ resetScroll: true });
    }
  });

  refs.packsRow.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-pack]");
    if (!btn) return;
    const next = btn.getAttribute("data-pack") ?? "";
    if (next !== state.selectedPack) {
      state.selectedPack = next;
      renderPacks();
      renderGrid({ resetScroll: true });
    }
  });

  refs.freqRow.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-freq]");
    if (!btn) return;
    const key = btn.getAttribute("data-freq");
    if (key && key !== state.settings.frequency) void handleFrequencyChange(key);
  });

  refs.gridContainer.addEventListener("click", (ev) => {
    const retryBtn = ev.target.closest("[data-retry-id]");
    if (retryBtn) return void loader.retry(retryBtn.getAttribute("data-retry-id"));
    const favBtn = ev.target.closest("[data-fav-id]");
    if (favBtn) return void handleToggleFavorite(favBtn.getAttribute("data-fav-id"));
    const editBtn = ev.target.closest("[data-edit-id]");
    if (editBtn) return openEditModal(editBtn.getAttribute("data-edit-id"));
    const sendBtn = ev.target.closest("[data-send-id]");
    if (sendBtn) {
      const item = state.byId.get(sendBtn.getAttribute("data-send-id"));
      if (item) void handleSendEmoji(item);
    }
  });
  refs.gridContainer.addEventListener(
    "error",
    (ev) => {
      const target = ev.target;
      if (target && target.tagName === "IMG") {
        const imgId = target.getAttribute("data-img-id");
        if (imgId) loader.markFailed(imgId);
      }
    },
    true
  );

  refs.editBackdrop.addEventListener("click", closeEditModal);
  refs.btnEditCancel.addEventListener("click", closeEditModal);
  refs.btnEditSave.addEventListener("click", () => void handleSaveEdit());
  refs.editCaption.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); void handleSaveEdit(); }
  });
  refs.editTags.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); void handleSaveEdit(); }
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      if (!refs.importModal.hidden) closeImportModal();
      else if (!refs.editModal.hidden) closeEditModal();
      return;
    }
    if (ev.key === "Tab") {
      const activeDialog = !refs.importModal.hidden
        ? refs.importModal.querySelector(".edit-dialog")
        : !refs.editModal.hidden
          ? refs.editModal.querySelector(".edit-dialog")
          : null;
      if (!activeDialog) return;
      const focusable = Array.from(
        activeDialog.querySelectorAll(
          'button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'
        )
      ).filter((el) => !el.closest("[hidden]") && el.offsetParent !== null);
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const active = document.activeElement;
      if (ev.shiftKey) {
        if (active === first || !activeDialog.contains(active)) {
          ev.preventDefault();
          last.focus();
        }
      } else if (active === last || !activeDialog.contains(active)) {
        ev.preventDefault();
        first.focus();
      }
    }
  });
  // 跨视图（global <-> aux_pane）切回时静默同步最新频率/收藏/目录（修复 P1-8）
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && state.hasLoadedOnce) {
      void fetchCatalogSilent({ force: true });
    }
  });
}

mountShell();
renderFreq();

app.ontoolresult = (result) => {
  if (!result || result.isError) {
    state.hasLoadedOnce = true;
    const msg = extractResultText(result, "打开表情包面板失败，请点刷新重试");
    setStatus(msg, true);
    refs.gridContainer.innerHTML = `<div class="empty-state">${escapeHtml(msg)}</div>`;
    return;
  }
  applyCatalogPayload(result.structuredContent, { clearImages: false });
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
  syncCapabilities();
  if (!state.hasLoadedOnce && getCaps().serverTools) {
    void fetchCatalogSilent({ force: false });
  }
};

await app.connect();
applyHostContext(app.getHostContext());
syncCapabilities();
setTimeout(() => void fetchCatalogSilent({ force: false }), FALLBACK_DELAY_MS);
