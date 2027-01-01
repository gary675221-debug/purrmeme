import { applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps";

const SAFE_IMAGE_URI_RE = /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/i;

export function isSafeImageDataUri(uri) {
  return typeof uri === "string" && SAFE_IMAGE_URI_RE.test(uri);
}

export function isAnimatedImageBytes(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 6) return false;
  const readAscii = (start, len) => {
    if (start < 0 || len < 0 || start + len > bytes.length) return "";
    let out = "";
    for (let i = 0; i < len; i += 1) out += String.fromCharCode(bytes[start + i]);
    return out;
  };
  const readU32LE = (off) =>
    (bytes[off] | (bytes[off + 1] << 8) | (bytes[off + 2] << 16) | (bytes[off + 3] << 24)) >>> 0;
  const readU32BE = (off) =>
    ((bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3]) >>> 0;

  const gifSig = readAscii(0, 6);
  if (gifSig === "GIF87a" || gifSig === "GIF89a") return true;

  if (bytes.length >= 12 && readAscii(0, 4) === "RIFF" && readAscii(8, 4) === "WEBP") {
    let offset = 12;
    while (offset + 8 <= bytes.length) {
      const fourcc = readAscii(offset, 4);
      const len = readU32LE(offset + 4);
      if (fourcc === "ANIM" || fourcc === "ANMF") return true;
      if (fourcc === "VP8X" && len >= 1 && offset + 9 <= bytes.length && (bytes[offset + 8] & 0x02) !== 0) {
        return true;
      }
      const step = 8 + len + (len & 1);
      if (len > bytes.length || step <= 0 || offset + step > bytes.length) break;
      offset += step;
    }
    return false;
  }

  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a
  ) {
    let offset = 8;
    while (offset + 8 <= bytes.length) {
      const len = readU32BE(offset);
      const type = readAscii(offset + 4, 4);
      if (type === "acTL") return true;
      if (type === "IDAT" || type === "IEND") return false;
      const step = 12 + len;
      if (len > bytes.length || step <= 0 || offset + step > bytes.length) break;
      offset += step;
    }
    return false;
  }

  return false;
}

export function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function formatEmojiToken(item) {
  return `[表情: ${String(item?.caption || item?.id || "").trim()}]`;
}

export function extractResultText(res, fallbackMsg) {
  if (Array.isArray(res?.content)) {
    const text = res.content
      .filter((p) => p?.type === "text" && typeof p.text === "string")
      .map((p) => p.text.trim())
      .filter(Boolean)
      .join(" ");
    if (text) return text;
  }
  return fallbackMsg;
}

export function unwrapToolResult(res, fallbackMsg) {
  if (!res || res.isError) throw new Error(extractResultText(res, fallbackMsg));
  return res.structuredContent ?? {};
}

export function applyHostContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

export function debounce(fn, ms) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

export async function copyTextToClipboard(text) {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch { /* fallback below */ }
  }
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.setAttribute("readonly", "");
    ta.style.cssText = "position:fixed;opacity:0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return Boolean(ok);
  } catch {
    return false;
  }
}

export function annotateCatalog(rawCatalog) {
  const list = Array.isArray(rawCatalog) ? rawCatalog : [];
  const byId = new Map();
  for (const item of list) {
    if (!item?.id) continue;
    item._search = [
      item.id,
      item.caption,
      item.mood,
      item.pack,
      ...(Array.isArray(item.tags) ? item.tags : []),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    byId.set(item.id, item);
  }
  return { list, byId };
}

export function filterCatalog(catalog, byId, { tab, selectedPack, search, favorites, recent, prioritizeAll = false }) {
  let items;
  if (tab === "recent") {
    items = (recent || []).map((id) => byId.get(id)).filter(Boolean);
  } else if (tab === "favorites") {
    items = (favorites || []).map((id) => byId.get(id)).filter(Boolean);
  } else if (prioritizeAll) {
    const ordered = [];
    const seen = new Set();
    const pushId = (id) => {
      const it = byId.get(id);
      if (it && !seen.has(it.id)) {
        seen.add(it.id);
        ordered.push(it);
      }
    };
    for (const id of favorites || []) pushId(id);
    for (const id of recent || []) pushId(id);
    for (const it of catalog) pushId(it.id);
    items = ordered;
  } else {
    items = catalog;
  }

  if (selectedPack) {
    items = items.filter((e) => e.pack === selectedPack);
  }
  const kw = String(search || "").trim().toLowerCase();
  if (kw) {
    items = items.filter((e) => (e._search || "").includes(kw));
  }
  return items;
}

export function renderMediaHtml(item, { src, failed, sending, titleText, oversizedText = "超过 720 KiB，请压缩后使用" }) {
  const safeId = escapeHtml(item.id);
  const safeCap = escapeHtml(item.caption || item.id);
  if (item.oversized) {
    return `<div class="ce-oversized">${escapeHtml(oversizedText)}</div>`;
  }
  if (src) {
    const dis = sending ? " disabled" : "";
    const ttl = escapeHtml(titleText || `点击发送：${item.caption || item.id}`);
    return `<button type="button" class="ce-thumb-btn" data-send-id="${safeId}" title="${ttl}"${dis}><img class="ce-thumb" data-img-id="${safeId}" src="${src}" alt="${safeCap}" decoding="async" /></button>`;
  }
  if (failed) {
    return `<button type="button" class="ce-retry-btn" data-retry-id="${safeId}">加载失败，点此重试</button>`;
  }
  return `<div class="ce-placeholder">加载中…</div>`;
}

export function createImageLoader(app, opts) {
  const {
    maxImages = 220,
    rootMargin = "240px",
    batchSize = 12,
    maxConcurrent = 2,
    isActive = () => true,
    getProtectedId = () => null,
    getItem,
    onMediaUpdated,
  } = opts;

  const images = new Map();
  const failed = new Set();
  const inFlight = new Set();
  const queued = new Set();
  let generation = 0;
  let activePumps = 0;
  let effectiveBatchSize = batchSize;
  let batchToolSupported = true;
  let observer = null;

  const getCaps = () => app.getHostCapabilities() || {};

  function setImage(id, uri) {
    if (!isSafeImageDataUri(uri)) return false;
    if (images.has(id)) images.delete(id);
    images.set(id, uri);
    failed.delete(id);
    const protectedId = getProtectedId();
    while (images.size > maxImages) {
      let evictKey = null;
      for (const k of images.keys()) {
        if (k !== protectedId) {
          evictKey = k;
          break;
        }
      }
      if (!evictKey) break;
      images.delete(evictKey);
    }
    return true;
  }

  function hydrateImages(map) {
    if (!map || typeof map !== "object") return;
    for (const [id, uri] of Object.entries(map)) setImage(id, uri);
  }

  function pruneToCatalog(byId) {
    const protectedId = getProtectedId();
    for (const id of [...images.keys()]) {
      if (id !== protectedId && !byId.has(id)) images.delete(id);
    }
  }

  function reset({ clearImages = false } = {}) {
    generation += 1;
    effectiveBatchSize = batchSize;
    queued.clear();
    inFlight.clear();
    failed.clear();
    if (clearImages) {
      const protectedId = getProtectedId();
      const keep = protectedId ? images.get(protectedId) : null;
      images.clear();
      if (protectedId && keep) images.set(protectedId, keep);
    }
    return generation;
  }

  function initObserver(rootEl) {
    if (observer) observer.disconnect();
    if (typeof IntersectionObserver !== "function") return;
    observer = new IntersectionObserver(
      (entries) => {
        if (!isActive()) return;
        let added = false;
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const id = entry.target.getAttribute("data-card-id");
          if (!id) continue;
          const item = getItem(id);
          if (!item || item.oversized) {
            observer.unobserve(entry.target);
            continue;
          }
          if (images.has(id)) {
            observer.unobserve(entry.target);
            continue;
          }
          if (failed.has(id) || inFlight.has(id)) continue;
          queued.add(id);
          added = true;
        }
        if (added) void pump();
      },
      { root: rootEl, rootMargin }
    );
  }

  function observeCards(container, cardMap) {
    if (!isActive()) return;
    if (!observer) {
      let count = 0;
      for (const id of cardMap.keys()) {
        if (count >= 24) break;
        const item = getItem(id);
        if (item && !item.oversized && !images.has(id) && !failed.has(id) && !inFlight.has(id)) {
          queued.add(id);
          count += 1;
        }
      }
      if (queued.size > 0) void pump();
      return;
    }
    observer.disconnect();
    for (const [id, el] of cardMap.entries()) {
      const item = getItem(id);
      if (item && !item.oversized && !images.has(id)) observer.observe(el);
    }
  }

  function unobserve(el) {
    if (observer && el) observer.unobserve(el);
  }

  async function fetchSingle(id, gen) {
    const item = getItem(id);
    if (!item || item.oversized || images.has(id) || inFlight.has(id) || !getCaps().serverTools) return;
    inFlight.add(id);
    try {
      const res = await app.callServerTool({ name: "app_get_emoji_image", arguments: { id } });
      if (gen !== generation) return;
      const sc = unwrapToolResult(res, "加载图片失败");
      if (!setImage(id, sc?.dataUri)) failed.add(id);
    } catch {
      if (gen === generation) failed.add(id);
    } finally {
      if (gen === generation) {
        inFlight.delete(id);
        onMediaUpdated(id);
      }
    }
  }

  async function pump() {
    if (!isActive() || !getCaps().serverTools) return;
    if (activePumps >= maxConcurrent || queued.size === 0) return;

    activePumps += 1;
    const gen = generation;
    let haltedOnFullDefer = false;

    try {
      while (gen === generation && isActive() && queued.size > 0) {
        const batch = [];
        for (const id of [...queued]) {
          queued.delete(id);
          const item = getItem(id);
          if (!item || item.oversized || images.has(id) || failed.has(id) || inFlight.has(id)) continue;
          batch.push(id);
          if (batch.length >= effectiveBatchSize) break;
        }
        if (batch.length === 0) break;

        if (batchToolSupported) {
          for (const id of batch) inFlight.add(id);
          try {
            const res = await app.callServerTool({
              name: "app_get_emoji_images",
              arguments: { ids: batch },
            });
            if (gen !== generation) break;
            const sc = unwrapToolResult(res, "批量加载失败");
            const imgs = sc?.images && typeof sc.images === "object" ? sc.images : {};
            const failedList = Array.isArray(sc?.failed) ? sc.failed : [];
            const deferredList = Array.isArray(sc?.deferred) ? sc.deferred : [];
            const deferredSet = new Set(deferredList);

            let loadedCount = 0;
            for (const [imgId, uri] of Object.entries(imgs)) {
              if (setImage(imgId, uri)) loadedCount += 1;
              else failed.add(imgId);
              inFlight.delete(imgId);
              onMediaUpdated(imgId);
            }
            for (const fid of failedList) {
              failed.add(fid);
              inFlight.delete(fid);
              onMediaUpdated(fid);
            }
            for (const did of deferredList) {
              inFlight.delete(did);
              if (!images.has(did) && !failed.has(did)) queued.add(did);
            }
            for (const id of batch) {
              if (inFlight.has(id)) {
                inFlight.delete(id);
                if (!images.has(id) && !failed.has(id) && !deferredSet.has(id)) {
                  failed.add(id);
                  onMediaUpdated(id);
                }
              }
            }
            if (deferredList.length > 0 && loadedCount > 0) {
              effectiveBatchSize = Math.max(1, Math.min(effectiveBatchSize, loadedCount));
            } else if (deferredList.length === 0 && batch.length === effectiveBatchSize) {
              effectiveBatchSize = Math.min(batchSize, effectiveBatchSize * 2);
            }
            if (deferredList.length > 0 && deferredList.length === batch.length) {
              haltedOnFullDefer = true;
              break;
            }
          } catch (err) {
            if (gen !== generation) break;
            for (const id of batch) inFlight.delete(id);
            const msg = String(err?.message || "").toLowerCase();
            // 仅在工具不存在时禁用批量通道，避免瞬时抖动永久退化为单图风暴（修复 P1-3）
            if (msg.includes("-32601") || msg.includes("unknown tool") || msg.includes("not found")) {
              batchToolSupported = false;
            }
            await Promise.all(batch.map((id) => fetchSingle(id, gen)));
          }
        } else {
          await Promise.all(batch.map((id) => fetchSingle(id, gen)));
        }
      }
    } finally {
      activePumps -= 1;
      // 修复 P1-2：无论是否发生跨代刷新，只要当前代仍有待拉图片且非全量退避，立即接力消费
      if (!haltedOnFullDefer && isActive() && queued.size > 0 && activePumps < maxConcurrent) {
        void pump();
      }
    }
  }

  function markFailed(id) {
    if (!id) return;
    images.delete(id);
    inFlight.delete(id);
    failed.add(id);
    onMediaUpdated(id);
  }

  async function retry(id) {
    if (!getCaps().serverTools) return false;
    failed.delete(id);
    onMediaUpdated(id);
    await fetchSingle(id, generation);
    return true;
  }

  return {
    images,
    failed,
    setImage,
    hydrateImages,
    pruneToCatalog,
    reset,
    initObserver,
    observeCards,
    unobserve,
    markFailed,
    retry,
    kick: () => void pump(),
  };
}
