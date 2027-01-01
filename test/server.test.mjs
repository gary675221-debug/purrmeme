import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { MAX_IMAGE_BYTES } from "../src/repo.mjs";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(TEST_DIR, "..", "src", "server.mjs");

const TINY_WEBP = Buffer.from(
  "UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
  "base64"
);

const UNIFORM_SOURCE_READ_ERROR =
  "无法读取指定的本地图片文件（文件不存在、无权限或非有效图片）。";

function makeSizedWebp(targetBytes) {
  const padLen = Math.max(0, targetBytes - TINY_WEBP.length);
  const buf = Buffer.concat([TINY_WEBP, Buffer.alloc(padLen, 0)]);
  buf.writeUInt32LE(buf.length - 8, 4);
  return buf;
}

class StdioMcpClient {
  constructor(args, env = {}) {
    this.nextId = 1;
    this.pending = new Map();
    this.stdoutBuf = "";
    this.stderr = "";
    this.closed = false;
    this.child = spawn(process.execPath, [SERVER_PATH, ...args], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, ...env },
    });

    this.child.stdout.setEncoding("utf8");
    this.child.stdout.on("data", (chunk) => {
      this.stdoutBuf += chunk;
      let nlIdx;
      while ((nlIdx = this.stdoutBuf.indexOf("\n")) >= 0) {
        const line = this.stdoutBuf.slice(0, nlIdx).trim();
        this.stdoutBuf = this.stdoutBuf.slice(nlIdx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg && msg.id !== undefined && this.pending.has(msg.id)) {
          const entry = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error) entry.reject(new Error(`RPC ${msg.error.code}: ${msg.error.message}`));
          else entry.resolve(msg.result);
        }
      }
    });

    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      if (this.stderr.length < 8192) this.stderr += chunk;
    });

    this.child.on("exit", () => {
      this.closed = true;
      for (const [, entry] of this.pending) {
        clearTimeout(entry.timer);
        entry.reject(new Error(`MCP server exited prematurely. stderr: ${this.stderr}`));
      }
      this.pending.clear();
    });
  }

  request(method, params = {}, timeoutMs = 5000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request timeout (${timeoutMs}ms): ${method}. stderr: ${this.stderr}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method, params = {}) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async initialize() {
    const init = await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "purrmeme-test", version: "1.0.0" },
    });
    this.notify("notifications/initialized");
    return init;
  }

  callTool(name, args = {}, timeoutMs = 5000) {
    return this.request("tools/call", { name, arguments: args }, timeoutMs);
  }

  async close() {
    if (this.closed) return;
    try {
      this.child.stdin.end();
    } catch {
      // ignore
    }
    await new Promise((resolve) => {
      const killTimer = setTimeout(() => {
        try {
          this.child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 1500);
      if (typeof killTimer.unref === "function") killTimer.unref();
      this.child.once("exit", () => {
        clearTimeout(killTimer);
        resolve();
      });
      try {
        this.child.kill("SIGTERM");
      } catch {
        clearTimeout(killTimer);
        resolve();
      }
    });
  }
}

async function createTestFixtureRepo() {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "purrmeme-srv-test-"));
  const repoDir = path.join(tmpDir, "repo");
  const dataDir = path.join(tmpDir, "data");
  const packDir = path.join(repoDir, "packs", "p");
  await fs.mkdir(packDir, { recursive: true });
  await fs.mkdir(dataDir, { recursive: true });

  const largeWebp = makeSizedWebp(500 * 1024);
  const oversizedWebp = makeSizedWebp(MAX_IMAGE_BYTES + 2048);

  await fs.writeFile(path.join(packDir, "tietie.webp"), TINY_WEBP);
  await fs.writeFile(path.join(packDir, "happy.webp"), TINY_WEBP);
  await fs.writeFile(path.join(packDir, "huge.webp"), oversizedWebp);
  await fs.writeFile(path.join(packDir, "empty.webp"), Buffer.alloc(0));
  await fs.writeFile(path.join(packDir, "large1.webp"), largeWebp);
  await fs.writeFile(path.join(packDir, "large2.webp"), largeWebp);
  await fs.writeFile(path.join(packDir, "large3.webp"), largeWebp);

  const manifest = {
    schemaVersion: 2,
    packs: [{ id: "p", name: "测试套系" }],
    emojis: [
      { id: "tietie", pack: "p", file: "packs/p/tietie.webp", caption: "贴贴", mood: "开心亲昵", tags: ["贴贴", "开心"] },
      { id: "happy", pack: "p", file: "packs/p/happy.webp", caption: "好耶", mood: "欢呼庆祝", tags: ["开心", "好耶"] },
      { id: "huge", pack: "p", file: "packs/p/huge.webp", caption: "超大图", mood: "震惊", tags: ["超大"] },
      { id: "empty", pack: "p", file: "packs/p/empty.webp", caption: "空图", mood: "无", tags: ["空"] },
      { id: "large1", pack: "p", file: "packs/p/large1.webp", caption: "大图1", mood: "大", tags: ["大图"] },
      { id: "large2", pack: "p", file: "packs/p/large2.webp", caption: "大图2", mood: "大", tags: ["大图"] },
      { id: "large3", pack: "p", file: "packs/p/large3.webp", caption: "大图3", mood: "大", tags: ["大图"] },
    ],
  };
  await fs.writeFile(path.join(repoDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  return { tmpDir, repoDir, dataDir };
}

test("非桌面端环境（CAT_EMOJI_HOST=cli）静默隔离：tools/list 为空且 send_emoji 返回 isError", async () => {
  const client = new StdioMcpClient([], { CAT_EMOJI_HOST: "cli" });
  try {
    await client.initialize();
    const listRes = await client.request("tools/list");
    assert.deepEqual(listRes.tools, []);

    const callRes = await client.callTool("send_emoji", { id: "tietie" });
    assert.equal(callRes.isError, true);
    assert.match(callRes.content[0].text, /非桌面端环境|静默隔离/);
  } finally {
    await client.close();
  }
});

test("桌面端 MCP 服务器全链路：send / search / list / panel / import / batch / edit / settings / refresh", async () => {
  const { tmpDir, repoDir, dataDir } = await createTestFixtureRepo();
  const client = new StdioMcpClient(
    [`--default-repo=${repoDir}`, `--data-dir=${dataDir}`],
    { CAT_EMOJI_HOST: "desktop" }
  );

  try {
    await client.initialize();

    const listTools = await client.request("tools/list");
    const toolNames = listTools.tools.map((t) => t.name);
    for (const expected of ["send_emoji", "search_emoji", "list_emojis", "open_emoji_panel", "import_emoji"]) {
      assert.ok(toolNames.includes(expected), `应注册工具 ${expected}`);
    }

    // send_emoji: 精确 ID
    const sendExact = await client.callTool("send_emoji", { id: "tietie" });
    assert.ok(!sendExact.isError);
    assert.match(sendExact.content[0].text, /^OK:tietie\|贴贴/);
    assert.ok(sendExact.structuredContent?.emoji?.dataUri?.startsWith("data:image/webp;base64,"));

    // send_emoji: 中文 query
    const sendQuery = await client.callTool("send_emoji", { query: "好耶" });
    assert.ok(!sendQuery.isError);
    assert.match(sendQuery.content[0].text, /^OK:/);

    // H-06 send_emoji: 超限精确 ID 回退至可用表情（不返回 isError）
    const sendHuge = await client.callTool("send_emoji", { id: "huge" });
    assert.ok(!sendHuge.isError);
    assert.match(sendHuge.content[0].text, /^OK:.*\[fallback\]/);
    assert.notEqual(sendHuge.structuredContent?.emoji?.id, "huge");

    // search_emoji
    const searchRes = await client.callTool("search_emoji", { query: "欢呼" });
    assert.ok(!searchRes.isError);
    assert.match(searchRes.content[0].text, /happy/);

    // list_emojis 标注超限与空文件
    const listRes = await client.callTool("list_emojis", {});
    assert.ok(!listRes.isError);
    const listText = listRes.content[0].text;
    assert.ok(listText.includes("huge") && listText.includes("[超限>720KiB]"));
    assert.ok(listText.includes("empty") && listText.includes("[空文件]"));

    // open_emoji_panel (有效仓库)
    const panelRes = await client.callTool("open_emoji_panel", {});
    assert.ok(!panelRes.isError);
    assert.equal(panelRes.structuredContent?.catalog?.length, 7);

    // import_emoji: UNC 路径拒绝
    const uncRes = await client.callTool("import_emoji", {
      imagePath: "\\\\evil\\share\\cat.png",
      caption: "坏图",
    });
    assert.equal(uncRes.isError, true);
    assert.match(uncRes.content[0].text, /UNC|网络共享|设备路径/);

    // H-04 import_emoji: 缺失路径 vs 非图片文件返回完全相同的通用错误
    const missingFile = path.join(tmpDir, "missing.png");
    const badFile = path.join(tmpDir, "fake.png");
    await fs.writeFile(badFile, "not a real image");
    const missRes = await client.callTool("import_emoji", { imagePath: missingFile, caption: "缺" });
    const badRes = await client.callTool("import_emoji", { imagePath: badFile, caption: "假" });
    assert.equal(missRes.isError, true);
    assert.equal(badRes.isError, true);
    assert.equal(missRes.content[0].text, UNIFORM_SOURCE_READ_ERROR);
    assert.equal(badRes.content[0].text, UNIFORM_SOURCE_READ_ERROR);

    // M-06 app_get_emoji_images: 预算分片 + 空文件/缺失 ID 归入 failed
    const batchRes = await client.callTool("app_get_emoji_images", {
      ids: ["large1", "large2", "large3", "empty", "no-such-id"],
    });
    assert.ok(!batchRes.isError);
    const batchSc = batchRes.structuredContent;
    assert.ok(batchSc.failed.includes("empty"));
    assert.ok(batchSc.failed.includes("no-such-id"));
    assert.ok(Object.keys(batchSc.images).length >= 1);
    assert.ok(batchSc.deferred.length >= 1);
    const loadedAndDeferred = new Set([...Object.keys(batchSc.images), ...batchSc.deferred]);
    assert.deepEqual([...loadedAndDeferred].sort(), ["large1", "large2", "large3"]);

    // app_edit_emoji
    const editRes = await client.callTool("app_edit_emoji", {
      id: "happy",
      caption: "超级好耶",
      mood: "超开心",
      tags: ["好耶", "庆祝"],
    });
    assert.ok(!editRes.isError);
    assert.equal(editRes.structuredContent?.emoji?.caption, "超级好耶");

    // app_update_settings (frequency + toggleFavoriteId + markUsedId)
    const setRes = await client.callTool("app_update_settings", {
      frequency: "active",
      toggleFavoriteId: "happy",
      markUsedId: "tietie",
    });
    assert.ok(!setRes.isError);
    assert.equal(setRes.structuredContent?.settings?.frequency, "active");
    assert.ok(setRes.structuredContent?.settings?.favorites?.includes("happy"));
    assert.equal(setRes.structuredContent?.settings?.recent?.[0], "tietie");

    // app_refresh_catalog
    const refreshRes = await client.callTool("app_refresh_catalog", {});
    assert.ok(!refreshRes.isError);
    assert.equal(refreshRes.structuredContent?.catalog?.length, 7);
    assert.equal(refreshRes.structuredContent?.scanReport?.hashesComputed, true);
  } finally {
    await client.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});

test("open_emoji_panel 在仓库目录缺失时通过 allowMissing 正常返回错误提示面板", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "purrmeme-srv-missing-"));
  const missingRepo = path.join(tmpDir, "nonexistent-repo");
  const dataDir = path.join(tmpDir, "data");
  await fs.mkdir(dataDir, { recursive: true });
  const client = new StdioMcpClient(
    [`--default-repo=${missingRepo}`, `--data-dir=${dataDir}`],
    { CAT_EMOJI_HOST: "desktop" }
  );

  try {
    await client.initialize();
    const res = await client.callTool("open_emoji_panel", {});
    assert.ok(!res.isError);
    assert.equal(res.structuredContent?.catalog?.length, 0);
    assert.ok(res.structuredContent?.scanReport?.errors?.length > 0);
  } finally {
    await client.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
