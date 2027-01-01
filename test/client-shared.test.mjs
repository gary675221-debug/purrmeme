import assert from "node:assert/strict";
import { test } from "node:test";
import {
  annotateCatalog,
  createImageLoader,
  escapeHtml,
  filterCatalog,
  formatEmojiToken,
  isAnimatedImageBytes,
  isSafeImageDataUri,
} from "../src/client-shared.mjs";

const TINY_PNG_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function makeWebpChunk(fourcc, payload) {
  const out = new Uint8Array(8 + payload.length + (payload.length & 1));
  for (let i = 0; i < 4; i += 1) out[i] = fourcc.charCodeAt(i);
  const view = new DataView(out.buffer);
  view.setUint32(4, payload.length, true);
  out.set(payload, 8);
  return out;
}

function makeWebpBytes(chunks) {
  const bodyLen = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(12 + bodyLen);
  const sig = "RIFF\x00\x00\x00\x00WEBP";
  for (let i = 0; i < 12; i += 1) out[i] = sig.charCodeAt(i);
  new DataView(out.buffer).setUint32(4, 4 + bodyLen, true);
  let off = 12;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function makeApngBytes({ actlAfterIdat = false } = {}) {
  const chunk = (type, len) => {
    const c = new Uint8Array(12 + len);
    new DataView(c.buffer).setUint32(0, len, false);
    for (let i = 0; i < 4; i += 1) c[4 + i] = type.charCodeAt(i);
    return c;
  };
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = chunk("IHDR", 13);
  const actl = chunk("acTL", 8);
  const idat = chunk("IDAT", 4);
  const iend = chunk("IEND", 0);
  const parts = actlAfterIdat ? [sig, ihdr, idat, actl, iend] : [sig, ihdr, actl, idat, iend];
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

test("isSafeImageDataUri 校验图片 MIME 与非空 Base64", () => {
  assert.equal(isSafeImageDataUri(TINY_PNG_URI), true);
  assert.equal(isSafeImageDataUri("data:image/jpeg;base64,AAAA"), true);
  assert.equal(isSafeImageDataUri("data:image/webp;base64,UklGRg=="), true);
  assert.equal(isSafeImageDataUri("data:image/gif;base64,R0lGODlh"), true);

  assert.equal(isSafeImageDataUri("data:image/png;base64,"), false);
  assert.equal(isSafeImageDataUri("data:image/svg+xml;base64,PHN2Zz4="), false);
  assert.equal(isSafeImageDataUri("javascript:alert(1)"), false);
  assert.equal(isSafeImageDataUri("https://example.com/cat.png"), false);
  assert.equal(isSafeImageDataUri(null), false);
});

test("isAnimatedImageBytes 识别 GIF / 动态 WebP / APNG 并过滤静态与截断字节", () => {
  const enc = new TextEncoder();
  assert.equal(isAnimatedImageBytes(enc.encode("GIF87a\x01")), true);
  assert.equal(isAnimatedImageBytes(enc.encode("GIF89a\x01")), true);

  const vp8xAnim = new Uint8Array(10);
  vp8xAnim[0] = 0x02;
  assert.equal(isAnimatedImageBytes(makeWebpBytes([makeWebpChunk("VP8X", vp8xAnim)])), true);
  assert.equal(isAnimatedImageBytes(makeWebpBytes([makeWebpChunk("ANIM", new Uint8Array(6))])), true);
  assert.equal(isAnimatedImageBytes(makeWebpBytes([makeWebpChunk("ANMF", new Uint8Array(16))])), true);

  const vp8xStatic = new Uint8Array(10);
  assert.equal(isAnimatedImageBytes(makeWebpBytes([makeWebpChunk("VP8X", vp8xStatic)])), false);
  assert.equal(isAnimatedImageBytes(makeWebpBytes([makeWebpChunk("VP8 ", new Uint8Array(8))])), false);

  assert.equal(isAnimatedImageBytes(makeApngBytes()), true);
  assert.equal(isAnimatedImageBytes(makeApngBytes({ actlAfterIdat: true })), false);
  assert.equal(isAnimatedImageBytes(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), false);
  assert.equal(isAnimatedImageBytes(new Uint8Array([1, 2, 3])), false);
  assert.equal(isAnimatedImageBytes(null), false);
});

test("escapeHtml / formatEmojiToken / annotateCatalog / filterCatalog 纯函数行为", () => {
  assert.equal(escapeHtml(`<img src="x" onerror='y'>&`), "&lt;img src=&quot;x&quot; onerror=&#39;y&#39;&gt;&amp;");
  assert.equal(formatEmojiToken({ id: "a", caption: "开心贴贴" }), "[表情: 开心贴贴]");
  assert.equal(formatEmojiToken({ id: "only-id" }), "[表情: only-id]");

  const { list, byId } = annotateCatalog([
    { id: "a", pack: "p1", caption: "好耶", mood: "欢呼", tags: ["开心"] },
    { id: "b", pack: "p1", caption: "委屈", mood: "哭哭", tags: ["难过"] },
    { id: "c", pack: "p2", caption: "敲代码", mood: "搬砖", tags: ["开心", "工作"] },
  ]);

  assert.equal(byId.size, 3);
  assert.deepEqual(
    filterCatalog(list, byId, { tab: "favorites", favorites: ["c", "a"], recent: [] }).map((e) => e.id),
    ["c", "a"]
  );
  assert.deepEqual(
    filterCatalog(list, byId, { tab: "recent", favorites: [], recent: ["b"] }).map((e) => e.id),
    ["b"]
  );
  assert.deepEqual(
    filterCatalog(list, byId, { tab: "all", selectedPack: "p1", search: "开心" }).map((e) => e.id),
    ["a"]
  );
  assert.deepEqual(
    filterCatalog(list, byId, {
      tab: "all",
      favorites: ["c"],
      recent: ["b"],
      prioritizeAll: true,
    }).map((e) => e.id),
    ["c", "b", "a"]
  );
});

test("createImageLoader: deferred 自适应缩批、markFailed、reset 与 -32601 单图回退", async () => {
  const flush = () => new Promise((r) => setTimeout(r, 20));
  const ids = ["i1", "i2", "i3", "i4", "i5", "i6"];
  const items = new Map(ids.map((id) => [id, { id, oversized: false }]));
  const updated = [];
  const batchSizes = [];
  const singleCalls = [];
  let mode = "defer";

  const mockApp = {
    getHostCapabilities: () => ({ serverTools: true }),
    callServerTool: async ({ name, arguments: args }) => {
      if (name === "app_get_emoji_images") {
        batchSizes.push(args.ids.length);
        if (mode === "defer") {
          const [first, ...rest] = args.ids;
          return {
            structuredContent: {
              images: { [first]: TINY_PNG_URI },
              failed: [],
              deferred: rest,
            },
          };
        }
        if (mode === "unknown") {
          throw new Error("-32601: unknown tool app_get_emoji_images");
        }
        const imgs = {};
        for (const id of args.ids) imgs[id] = TINY_PNG_URI;
        return { structuredContent: { images: imgs, failed: [], deferred: [] } };
      }
      if (name === "app_get_emoji_image") {
        singleCalls.push(args.id);
        return { structuredContent: { id: args.id, dataUri: TINY_PNG_URI } };
      }
      throw new Error(`unexpected tool: ${name}`);
    },
  };

  const loader = createImageLoader(mockApp, {
    batchSize: 4,
    maxConcurrent: 1,
    getItem: (id) => items.get(id),
    onMediaUpdated: (id) => updated.push(id),
  });

  // 1. 自适应缩批：首批请求 4 张，服务端只返回 1 张并 defer 3 张，后续批次应收缩为 1 张
  loader.observeCards(null, new Map(ids.slice(0, 4).map((id) => [id, {}])));
  await flush();
  assert.equal(batchSizes[0], 4);
  assert.ok(batchSizes.length >= 2 && batchSizes[1] === 1, `应收缩为 1，实际: ${batchSizes}`);
  assert.equal(loader.images.size, 4);

  // 2. markFailed 将已加载图片移出 images、加入 failed 并触发回调
  updated.length = 0;
  loader.markFailed("i1");
  assert.equal(loader.images.has("i1"), false);
  assert.equal(loader.failed.has("i1"), true);
  assert.deepEqual(updated, ["i1"]);

  // 3. reset 清空状态并恢复默认 batchSize (4)
  loader.reset({ clearImages: true });
  assert.equal(loader.failed.size, 0);
  assert.equal(loader.images.size, 0);
  mode = "normal";
  batchSizes.length = 0;
  loader.observeCards(null, new Map(ids.slice(0, 4).map((id) => [id, {}])));
  await flush();
  assert.equal(batchSizes[0], 4, `reset 后应恢复初始 batchSize=4，实际: ${batchSizes}`);

  // 4. -32601 未知工具错误后自动回退为 app_get_emoji_image 单图调用
  loader.reset({ clearImages: true });
  mode = "unknown";
  batchSizes.length = 0;
  singleCalls.length = 0;
  loader.observeCards(null, new Map([["i5", {}], ["i6", {}]]));
  await flush();
  assert.equal(batchSizes.length, 1);
  assert.deepEqual(singleCalls.sort(), ["i5", "i6"]);
  assert.equal(loader.images.has("i5"), true);
  assert.equal(loader.images.has("i6"), true);

  // 后续调用应直接走单图通道，不再请求 app_get_emoji_images
  batchSizes.length = 0;
  singleCalls.length = 0;
  loader.reset({ clearImages: true });
  loader.observeCards(null, new Map([["i1", {}]]));
  await flush();
  assert.equal(batchSizes.length, 0);
  assert.deepEqual(singleCalls, ["i1"]);
});
