import { App } from "@modelcontextprotocol/ext-apps";
import {
  isSafeImageDataUri,
  escapeHtml,
  formatEmojiToken,
  extractResultText,
  unwrapToolResult,
  applyHostContext,
  debounce,
  annotateCatalog,
  filterCatalog,
  renderMediaHtml,
  createImageLoader,
} from "./client-shared.mjs";

const app = new App({ name: "CatEmojiInline", version: "1.18.0" }, {});
const rootEl = document.getElementById("root");
const $ = (id) => document.getElementById(id);

const state = {
  loading: true,
  error: "",
  emoji: null,
  quickReplies: [],
  pickerOpen: false,
  catalogLoading: false,
  catalogLoaded: false,
  drawerDirty: false,
  catalog: [],
  byId: new Map(),
  packs: [],
  selectedPack: "",
  cardElById: new Map(),
  recent: [],
  favorites: [],
  tab: "all",
  search: "",
  sending: false,
  statusText: "",
  statusIsError: false,
};

let refs = null;

const loader = createImageLoader(app, {
  maxImages: 160,
  rootMargin: "160px",
  batchSize: 12,
  maxConcurrent: 2,
  isActive: () => state.pickerOpen,
  getProtectedId: () => state.emoji?.id || null,
  getItem: (id) => state.byId.get(id),
  onMediaUpdated: (id) => patchCardMedia(id),
});

const getCaps = () => app.getHostCapabilities() || {};

function setStatus(text, isError = false) {
  state.statusText = text || "";
  state.statusIsError = Boolean(isError);
  if (!refs) return;
  refs.status.textContent = state.statusText;
  refs.status.hidden = !state.statusText;
  refs.status.classList.toggle("is-error", state.statusIsError);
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
    oversizedText: "图片超限",
  });
}

function renderStickerArea() {
  if (!refs) return;
  refs.loading.hidden = !state.loading;
  refs.error.hidden = state.loading || !state.error;
  if (state.error) refs.error.textContent = state.error;

  const hasEmoji = !state.loading && !state.error && Boolean(state.emoji);
  refs.stickerBox.hidden = !hasEmoji;
  refs.actionRow.hidden = !hasEmoji || !getCaps().message;
  if (hasEmoji) {
    refs.stickerImg.src = state.emoji.dataUri;
    refs.stickerImg.alt = state.emoji.caption || "猫猫表情包";
    renderQuickReplies();
  }
  if (!hasEmoji) {
    state.pickerOpen = false;
    refs.drawer.hidden = true;
    refs.toggleBtn.setAttribute("aria-expanded", "false");
  }
}

function renderQuickReplies() {
  if (!refs?.quickReplies) return;
  const list = state.quickReplies;
  refs.quickReplies.hidden = list.length === 0;
  refs.quickReplies.innerHTML = list
    .map((q) => `<button type="button" class="ce-pill" data-quick-id="${escapeHtml(q.id)}"${state.sending ? " disabled" : ""}>${escapeHtml(q.caption)}</button>`)
    .join("");
}

function renderTabs() {
  if (!refs) return;
  const recentCount = state.recent.filter((id) => state.byId.has(id)).length;
  const favCount = state.favorites.filter((id) => state.byId.has(id)).length;
  refs.tabAll.textContent = `全部 (${state.catalog.length})`;
  refs.tabRecent.textContent = `最近 (${recentCount})`;
  refs.tabFav.textContent = `收藏 (${favCount})`;
  refs.tabAll.classList.toggle("active", state.tab === "all");
  refs.tabRecent.classList.toggle("active", state.tab === "recent");
  refs.tabFav.classList.toggle("active", state.tab === "favorites");
}

function renderPacks() {
  if (!refs?.packsRow) return;
  if (state.packs.length <= 1) {
    state.selectedPack = "";
    refs.packsRow.hidden = true;
    return;
  }
  refs.packsRow.hidden = false;
  if (state.selectedPack && !state.packs.some((p) => p.id === state.selectedPack)) {
    state.selectedPack = "";
  }
  refs.packsRow.innerHTML = [
    `<button type="button" class="ce-pill${state.selectedPack === "" ? " active" : ""}" data-pack="">全部</button>`,
    ...state.packs.map((p) =>
      `<button type="button" class="ce-pill${state.selectedPack === p.id ? " active" : ""}" data-pack="${escapeHtml(p.id)}">${escapeHtml(p.name)}</button>`
    ),
  ].join("");
}

function renderMiniGrid({ resetScroll = false } = {}) {
  if (!refs) return;
  state.drawerDirty = false;
  state.cardElById.clear();
  if (resetScroll) refs.miniGrid.scrollTop = 0;

  if (state.catalogLoading && state.catalog.length === 0) {
    refs.miniGrid.innerHTML = `<div class="empty-state">正在加载表情包…</div>`;
    return;
  }

  const items = filterCatalog(state.catalog, state.byId, {
    tab: state.tab,
    selectedPack: state.selectedPack,
    search: state.search,
    favorites: state.favorites,
    recent: state.recent,
    prioritizeAll: true,
  });

  if (items.length === 0) {
    const emptyMsg = state.search.trim()
      ? "没有找到匹配的猫猫表情包"
      : state.tab === "favorites"
        ? "还没有收藏表情包，可在侧边栏点 ★ 收藏"
        : state.tab === "recent"
          ? "暂无最近发送记录"
          : "当前分类暂无表情包";
    refs.miniGrid.innerHTML = `<div class="empty-state">${escapeHtml(emptyMsg)}</div>`;
    return;
  }

  refs.miniGrid.innerHTML = items
    .map((item) => {
      const media = renderMediaHtml(item, {
        src: loader.images.get(item.id) || "",
        failed: loader.failed.has(item.id),
        sending: state.sending,
        oversizedText: "图片超限",
      });
      return `<div class="mini-card" data-card-id="${escapeHtml(item.id)}"><div class="ce-media mini-media">${media}</div><div class="mini-caption">${escapeHtml(item.caption || item.id)}</div></div>`;
    })
    .join("");

  refs.miniGrid.querySelectorAll(".mini-card[data-card-id]").forEach((el) => {
    const id = el.getAttribute("data-card-id");
    if (id) state.cardElById.set(id, el);
  });

  if (state.pickerOpen) loader.observeCards(refs.miniGrid, state.cardElById);
}

async function loadCatalog(silent = false) {
  if (state.catalogLoading || !getCaps().serverTools) return;
  state.catalogLoading = true;
  if (!silent && !state.catalogLoaded) {
    setStatus("正在读取表情包列表…");
    renderMiniGrid();
  }
  try {
    const res = await app.callServerTool({ name: "app_list_catalog", arguments: {} });
    const sc = unwrapToolResult(res, "加载表情包目录失败");
    const { list, byId } = annotateCatalog(sc?.catalog);
    state.catalog = list;
    state.byId = byId;
    state.packs = Array.isArray(sc?.packs) ? sc.packs : [];
    state.recent = Array.isArray(sc?.settings?.recent) ? sc.settings.recent.map(String) : [];
    state.favorites = Array.isArray(sc?.settings?.favorites) ? sc.settings.favorites.map(String) : [];
    state.catalogLoaded = true;
    loader.pruneToCatalog(byId);
    loader.hydrateImages(sc?.initialImages);
    if (state.catalog.length <= 9) {
      refs.search.hidden = true;
      state.search = "";
      refs.search.value = "";
    } else {
      refs.search.hidden = false;
    }
    renderTabs();
    renderPacks();
    renderMiniGrid();
    if (!silent) setStatus("");
  } catch (err) {
    if (!silent) setStatus(`读取失败：${err?.message || "请重试"}`, true);
  } finally {
    state.catalogLoading = false;
  }
}

async function sendReplyEmoji(item) {
  if (state.sending || !item || !getCaps().message) return;
  const note = refs.note ? refs.note.value.trim() : "";
  const token = formatEmojiToken(item);
  const text = note ? `${note}\n${token}` : token;

  state.sending = true;
  refs.drawer.querySelectorAll("[data-send-id]").forEach((b) => { b.disabled = true; });
  refs.quickReplies.querySelectorAll("[data-quick-id]").forEach((b) => { b.disabled = true; });
  setStatus(`正在发送：${item.caption}…`);

  try {
    const res = await app.sendMessage({ role: "user", content: [{ type: "text", text }] });
    if (res?.isError) throw new Error(extractResultText(res, "宿主拒绝发送消息"));
    if (refs.note) refs.note.value = "";
    state.pickerOpen = false;
    refs.drawer.hidden = true;
    refs.toggleBtn.setAttribute("aria-expanded", "false");
    state.recent = [item.id, ...state.recent.filter((x) => x !== item.id)].slice(0, 30);
    state.drawerDirty = true;
    renderTabs();
    setStatus(`已发送：${item.caption}`);
    // 乐观更新 + 异步通知服务端，不阻塞连续斗图
    if (getCaps().serverTools) {
      void app.callServerTool({ name: "app_update_settings", arguments: { markUsedId: item.id } }).catch(() => {});
    }
  } catch (err) {
    setStatus(`发送失败：${err?.message || "请重试"}`, true);
  } finally {
    state.sending = false;
    refs.drawer.querySelectorAll("[data-send-id]").forEach((b) => { b.disabled = false; });
    refs.quickReplies.querySelectorAll("[data-quick-id]").forEach((b) => { b.disabled = false; });
  }
}

function mountShell() {
  rootEl.innerHTML = `
    <div class="inline-wrap">
      <div class="loading" id="inline-loading">正在亮出猫猫表情包…</div>
      <div class="error-box" id="inline-error" hidden></div>
      <div class="sticker-box" id="sticker-box" hidden>
        <img class="sticker-img" id="sticker-img" alt="猫猫表情包" decoding="async" />
      </div>
      <div class="action-row" id="action-row" hidden>
        <div class="quick-replies" id="quick-replies" hidden></div>
        <button type="button" class="ce-pill" id="btn-toggle-picker" aria-expanded="false">回敬表情包</button>
      </div>
      <div class="status-line" id="inline-status" hidden></div>
      <section class="drawer" id="inline-drawer" hidden>
        <div class="drawer-tabs" id="drawer-tabs">
          <button type="button" class="ce-pill active" data-tab="all" id="tab-all">全部</button>
          <button type="button" class="ce-pill" data-tab="recent" id="tab-recent">最近</button>
          <button type="button" class="ce-pill" data-tab="favorites" id="tab-fav">收藏</button>
        </div>
        <div class="packs-row" id="inline-packs" hidden></div>
        <input id="inline-search" class="ce-input" type="text" placeholder="搜索表情包…" hidden />
        <div class="mini-grid" id="mini-grid"></div>
        <input id="inline-note" class="ce-input" type="text" placeholder="附带一句话（选填，填完再点图）" />
      </section>
    </div>`;

  refs = {
    loading: $("inline-loading"),
    error: $("inline-error"),
    stickerBox: $("sticker-box"),
    stickerImg: $("sticker-img"),
    actionRow: $("action-row"),
    quickReplies: $("quick-replies"),
    toggleBtn: $("btn-toggle-picker"),
    status: $("inline-status"),
    drawer: $("inline-drawer"),
    tabs: $("drawer-tabs"),
    tabAll: $("tab-all"),
    tabRecent: $("tab-recent"),
    tabFav: $("tab-fav"),
    packsRow: $("inline-packs"),
    search: $("inline-search"),
    miniGrid: $("mini-grid"),
    note: $("inline-note"),
  };

  loader.initObserver(refs.miniGrid);

  refs.quickReplies.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-quick-id]");
    if (!btn) return;
    const id = btn.getAttribute("data-quick-id");
    const item = state.byId.get(id) || state.quickReplies.find((q) => q.id === id);
    if (item) void sendReplyEmoji(item);
  });

  refs.toggleBtn.addEventListener("click", () => {
    state.pickerOpen = !state.pickerOpen;
    refs.drawer.hidden = !state.pickerOpen;
    refs.toggleBtn.setAttribute("aria-expanded", String(state.pickerOpen));
    if (state.pickerOpen) {
      if (!state.catalogLoaded) {
        void loadCatalog(false);
      } else {
        if (state.drawerDirty || state.cardElById.size === 0) renderMiniGrid({ resetScroll: true });
        else loader.observeCards(refs.miniGrid, state.cardElById);
        // 静默拉取最新收藏/标签，保持与侧边栏同步（修复 P1-8）
        void loadCatalog(true);
      }
    }
  });

  refs.tabs.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-tab]");
    if (!btn) return;
    const next = btn.getAttribute("data-tab");
    if (next && next !== state.tab) {
      state.tab = next;
      renderTabs();
      renderMiniGrid({ resetScroll: true });
    }
  });

  refs.packsRow.addEventListener("click", (ev) => {
    const btn = ev.target.closest("[data-pack]");
    if (!btn) return;
    const next = btn.getAttribute("data-pack") ?? "";
    if (next !== state.selectedPack) {
      state.selectedPack = next;
      renderPacks();
      renderMiniGrid({ resetScroll: true });
    }
  });

  const onSearchDebounced = debounce(() => renderMiniGrid({ resetScroll: true }), 100);
  refs.search.addEventListener("input", () => {
    state.search = refs.search.value;
    onSearchDebounced();
  });

  refs.miniGrid.addEventListener("click", (ev) => {
    const retryBtn = ev.target.closest("[data-retry-id]");
    if (retryBtn) {
      void loader.retry(retryBtn.getAttribute("data-retry-id"));
      return;
    }
    const sendBtn = ev.target.closest("[data-send-id]");
    if (sendBtn) {
      const item = state.byId.get(sendBtn.getAttribute("data-send-id"));
      if (item) void sendReplyEmoji(item);
    }
  });
  refs.miniGrid.addEventListener(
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
  refs.stickerImg.addEventListener("error", () => {
    if (state.loading || !state.emoji) return;
    state.error = "表情包图片已损坏或无法解码";
    refs.stickerBox.hidden = true;
    refs.actionRow.hidden = true;
    state.pickerOpen = false;
    refs.drawer.hidden = true;
    refs.toggleBtn.setAttribute("aria-expanded", "false");
    refs.error.textContent = state.error;
    refs.error.hidden = false;
  });
}

mountShell();
renderStickerArea();

app.ontoolinput = () => {
  state.loading = true;
  state.error = "";
  renderStickerArea();
};

app.ontoolresult = (result) => {
  state.loading = false;
  if (!result || result.isError) {
    state.emoji = null;
    state.quickReplies = [];
    state.error = extractResultText(result, "发送猫猫表情包失败，请重试");
    renderStickerArea();
    return;
  }
  const emoji = result.structuredContent?.emoji;
  if (!emoji || !isSafeImageDataUri(emoji.dataUri)) {
    state.emoji = null;
    state.quickReplies = [];
    state.error = "未收到合法的表情包图片数据";
    renderStickerArea();
    return;
  }
  state.error = "";
  state.emoji = { id: String(emoji.id || ""), caption: String(emoji.caption || "猫猫表情包"), dataUri: emoji.dataUri };
  state.quickReplies = Array.isArray(result.structuredContent?.quickReplies)
    ? result.structuredContent.quickReplies
        .filter((q) => q && typeof q.id === "string" && q.id.trim())
        .slice(0, 3)
        .map((q) => ({ id: q.id.trim(), caption: String(q.caption || q.id).trim() }))
    : [];
  if (state.emoji.id) loader.setImage(state.emoji.id, state.emoji.dataUri);
  renderStickerArea();
};

app.onhostcontextchanged = (ctx) => {
  applyHostContext(ctx);
  renderStickerArea();
};

await app.connect();
applyHostContext(app.getHostContext());
renderStickerArea();
