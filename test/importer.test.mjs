import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  detectImageFormat,
  importEmojiImage,
  isAnimatedImageBuffer,
  probeWebpEncoder,
} from "../src/importer.mjs";
import { MAX_IMAGE_BYTES, invalidateRepoCache } from "../src/repo.mjs";

// 最小合法 1x1 PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

// 最小合法 1x1 无损 WebP
const TINY_WEBP = Buffer.from(
  "UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=",
  "base64"
);

// 最小合法 JPEG 文件头（用于 Magic Bytes 检测）
const TINY_JPEG_HEADER = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);

// 最小合法 GIF89a 文件头（用于 Magic Bytes 与动图检测）
const TINY_GIF_HEADER = Buffer.from("GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!", "binary");

const UNIFORM_SOURCE_READ_ERROR =
  "无法读取指定的本地图片文件（文件不存在、无权限或非有效图片）。";

function makeWebpChunk(fourcc, payload) {
  const header = Buffer.alloc(8);
  header.write(fourcc, 0, 4, "ascii");
  header.writeUInt32LE(payload.length, 4);
  const pad = payload.length & 1 ? Buffer.from([0]) : Buffer.alloc(0);
  return Buffer.concat([header, payload, pad]);
}

function makeWebpContainer(chunks) {
  const body = Buffer.concat(chunks);
  const head = Buffer.alloc(12);
  head.write("RIFF", 0, 4, "ascii");
  head.writeUInt32LE(4 + body.length, 4);
  head.write("WEBP", 8, 4, "ascii");
  return Buffer.concat([head, body]);
}

function makePngChunk(type, payload = Buffer.alloc(0)) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(payload.length, 0);
  header.write(type, 4, 4, "ascii");
  const crc = Buffer.alloc(4);
  return Buffer.concat([header, payload, crc]);
}

function makeSyntheticApng({ extraBytes = 0, actlAfterIdat = false } = {}) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = makePngChunk("IHDR", Buffer.alloc(13));
  const actlData = Buffer.alloc(8);
  actlData.writeUInt32BE(2, 0);
  actlData.writeUInt32BE(0, 4);
  const actl = makePngChunk("acTL", actlData);
  const idat = makePngChunk("IDAT", Buffer.alloc(Math.max(4, extraBytes)));
  const iend = makePngChunk("IEND");
  return actlAfterIdat
    ? Buffer.concat([sig, ihdr, idat, actl, iend])
    : Buffer.concat([sig, ihdr, actl, idat, iend]);
}

function makeAnimatedWebp({ mode = "vp8x", extraBytes = 0 } = {}) {
  const chunks = [];
  if (mode === "vp8x") {
    const vp8x = Buffer.alloc(10);
    vp8x[0] = 0x02; // animation flag
    chunks.push(makeWebpChunk("VP8X", vp8x));
  } else if (mode === "anim") {
    chunks.push(makeWebpChunk("ANIM", Buffer.alloc(6)));
  } else if (mode === "anmf") {
    chunks.push(makeWebpChunk("ANMF", Buffer.alloc(16)));
  }
  if (extraBytes > 0) {
    chunks.push(makeWebpChunk("VP8 ", Buffer.alloc(extraBytes)));
  }
  return makeWebpContainer(chunks);
}

async function withTempRepo(fn, initialManifest = undefined) {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cat-emoji-importer-test-"));
  try {
    if (initialManifest !== undefined) {
      const content =
        typeof initialManifest === "string"
          ? initialManifest
          : JSON.stringify(initialManifest, null, 2) + "\n";
      await fs.writeFile(path.join(tmpDir, "manifest.json"), content, "utf8");
    }
    await fn(tmpDir);
  } finally {
    invalidateRepoCache(tmpDir);
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

test("detectImageFormat: 正确识别 PNG / JPEG / GIF / WebP 并拒绝非法数据", () => {
  assert.deepEqual(detectImageFormat(TINY_PNG), { ext: ".png", mime: "image/png" });
  assert.deepEqual(detectImageFormat(TINY_JPEG_HEADER), { ext: ".jpg", mime: "image/jpeg" });
  assert.deepEqual(detectImageFormat(TINY_GIF_HEADER), { ext: ".gif", mime: "image/gif" });
  assert.deepEqual(detectImageFormat(TINY_WEBP), { ext: ".webp", mime: "image/webp" });

  assert.equal(detectImageFormat(Buffer.from("GIF87a\x00\x00", "ascii"))?.ext, ".gif");
  assert.equal(detectImageFormat(Buffer.from("not an image")), null);
  assert.equal(detectImageFormat(Buffer.from([0x89, 0x50])), null);
  assert.equal(detectImageFormat(null), null);
});

test("H-03 isAnimatedImageBuffer: 正确区分 GIF / 动态 WebP / APNG 与静态或损坏图片", () => {
  // GIF87a / GIF89a
  assert.equal(isAnimatedImageBuffer(Buffer.from("GIF87a\x01\x00", "binary")), true);
  assert.equal(isAnimatedImageBuffer(TINY_GIF_HEADER), true);

  // 动态 WebP: VP8X flag 0x02 / ANIM / ANMF
  assert.equal(isAnimatedImageBuffer(makeAnimatedWebp({ mode: "vp8x" })), true);
  assert.equal(isAnimatedImageBuffer(makeAnimatedWebp({ mode: "anim" })), true);
  assert.equal(isAnimatedImageBuffer(makeAnimatedWebp({ mode: "anmf" })), true);

  // 静态 WebP
  const staticVp8x = Buffer.alloc(10);
  staticVp8x[0] = 0x00;
  assert.equal(isAnimatedImageBuffer(makeWebpContainer([makeWebpChunk("VP8X", staticVp8x)])), false);
  assert.equal(isAnimatedImageBuffer(TINY_WEBP), false);

  // APNG（acTL 在 IDAT 之前）vs 静态 PNG / acTL 在 IDAT 之后
  assert.equal(isAnimatedImageBuffer(makeSyntheticApng()), true);
  assert.equal(isAnimatedImageBuffer(TINY_PNG), false);
  assert.equal(isAnimatedImageBuffer(makeSyntheticApng({ actlAfterIdat: true })), false);

  // 截断或非法输入
  assert.equal(isAnimatedImageBuffer(null), false);
  assert.equal(isAnimatedImageBuffer(Buffer.alloc(0)), false);
  assert.equal(isAnimatedImageBuffer(Buffer.from("RIFF\x00\x00\x00\x00WEBP", "binary")), false);
  assert.equal(isAnimatedImageBuffer(Buffer.from("GIF8")), false);
  assert.equal(isAnimatedImageBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00])), false);
  // 异常超大 chunk 长度不死循环
  const badLenWebp = Buffer.from("RIFF\x20\x00\x00\x00WEBPVP8X\xff\xff\xff\xff\x00\x00", "binary");
  assert.equal(isAnimatedImageBuffer(badLenWebp), false);
});

test("M-07 Base64 PNG 导入：convertToWebp=false 保留 PNG，默认 convertToWebp=true 按编码器严格转换", async () => {
  const encoder = await probeWebpEncoder();

  await withTempRepo(async (repoDir) => {
    // 显式关闭转码 -> 保持 PNG 且字节一致
    const resNoConv = await importEmojiImage({
      repoDir,
      dataBase64: `data:image/png;base64,${TINY_PNG.toString("base64")}`,
      fileName: "开心猫猫.png",
      caption: "开心贴贴",
      mood: "开心、撒娇",
      tags: "开心,贴贴 治愈",
      convertToWebp: false,
    });

    assert.equal(resNoConv.convertedFrom, null);
    assert.equal(resNoConv.emoji.pack, "custom");
    assert.equal(resNoConv.emoji.file, "packs/custom/开心猫猫.png");
    assert.equal(resNoConv.emoji.caption, "开心贴贴");
    assert.equal(resNoConv.emoji.mood, "开心、撒娇");
    assert.deepEqual(resNoConv.emoji.tags, ["开心", "贴贴", "治愈"]);
    assert.ok(resNoConv.dataUri.startsWith("data:image/png;base64,"));
    assert.ok(resNoConv.emoji.sha256);

    const diskBuf = await fs.readFile(path.join(repoDir, resNoConv.emoji.file));
    assert.deepEqual(diskBuf, TINY_PNG);

    // 默认 convertToWebp: true（纯 base64）
    const altPng = Buffer.concat([TINY_PNG, Buffer.from("alt")]);
    const resAuto = await importEmojiImage({
      repoDir,
      dataBase64: altPng.toString("base64"),
      fileName: "plain-cat.png",
    });

    if (encoder) {
      assert.ok(
        resAuto.emoji.file.endsWith(".webp") && resAuto.convertedFrom === ".png",
        `检测到 WebP 编码器 (${encoder.type}) 时必须转为 .webp，实际: file=${resAuto.emoji.file}, convertedFrom=${resAuto.convertedFrom}`
      );
      assert.ok(resAuto.dataUri.startsWith("data:image/webp;base64,"));
    } else {
      assert.equal(resAuto.emoji.file, "packs/custom/plain-cat.png");
      assert.equal(resAuto.convertedFrom, null);
      assert.ok(resAuto.dataUri.startsWith("data:image/png;base64,"));
    }
    assert.equal(resAuto.emoji.caption, "plain-cat");
    assert.deepEqual(resAuto.emoji.tags, ["plain-cat"]);
    assert.equal(resAuto.repo.catalog.length, 2);
  });
});

test("Base64 WebP 导入：保留 WebP 格式并写入 manifest.json", async () => {
  await withTempRepo(async (repoDir) => {
    const res = await importEmojiImage({
      repoDir,
      dataBase64: `data:image/webp;base64,${TINY_WEBP.toString("base64")}`,
      fileName: "cute.webp",
      pack: "My_Pack!!",
      caption: "软萌",
      tags: ["可爱", "可爱", "软萌"],
    });

    assert.equal(res.convertedFrom, null);
    assert.equal(res.emoji.pack, "my_pack");
    assert.equal(res.emoji.file, "packs/my_pack/cute.webp");
    assert.deepEqual(res.emoji.tags, ["可爱", "软萌"]);
    assert.ok(res.dataUri.startsWith("data:image/webp;base64,"));

    const manifest = JSON.parse(await fs.readFile(path.join(repoDir, "manifest.json"), "utf8"));
    assert.equal(manifest.schemaVersion, 2);
    assert.equal(manifest.emojis.length, 1);
    assert.equal(manifest.emojis[0].file, "packs/my_pack/cute.webp");
  });
});

test("sourcePath 导入：关闭转码保持原图，默认路径按编码器可用性严格断言 WebP 转换", async () => {
  const encoder = await probeWebpEncoder();

  await withTempRepo(async (repoDir) => {
    const srcDir = await fs.mkdtemp(path.join(os.tmpdir(), "cat-emoji-src-"));
    try {
      const srcFile1 = path.join(srcDir, "raw-cat.png");
      await fs.writeFile(srcFile1, TINY_PNG);

      // 关闭 WebP 自动转换
      const resNoConv = await importEmojiImage({
        repoDir,
        sourcePath: srcFile1,
        convertToWebp: false,
        caption: "原图猫猫",
      });
      assert.equal(resNoConv.convertedFrom, null);
      assert.equal(resNoConv.emoji.file, "packs/custom/raw-cat.png");
      assert.ok(resNoConv.dataUri.startsWith("data:image/png;base64,"));

      // 默认路径导入（严格校验编码器存在时必然转码为 .webp）
      const srcFile2 = path.join(srcDir, "auto-cat.png");
      await fs.writeFile(srcFile2, Buffer.concat([TINY_PNG, Buffer.from("auto")]));
      const resAuto = await importEmojiImage({
        repoDir,
        sourcePath: srcFile2,
        caption: "自动导入猫猫",
      });
      if (encoder) {
        assert.ok(
          resAuto.emoji.file.endsWith(".webp") && resAuto.convertedFrom === ".png",
          `检测到编码器 (${encoder.type}) 时必须严格转换为 WebP，实际: file=${resAuto.emoji.file}, convertedFrom=${resAuto.convertedFrom}`
        );
        assert.ok(resAuto.dataUri.startsWith("data:image/webp;base64,"));
      } else {
        assert.equal(resAuto.emoji.file, "packs/custom/auto-cat.png");
        assert.equal(resAuto.convertedFrom, null);
      }
      const written = await fs.readFile(path.join(repoDir, resAuto.emoji.file));
      assert.ok(detectImageFormat(written));
    } finally {
      await fs.rm(srcDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

test("H-03 动图无损保留：动态 WebP 与 APNG 经 Base64 与 sourcePath 导入均原样保存", async () => {
  const animWebp = makeAnimatedWebp({ mode: "vp8x", extraBytes: 12 });
  const animWebp2 = makeAnimatedWebp({ mode: "anim", extraBytes: 16 });
  const apng1 = makeSyntheticApng({ extraBytes: 12 });
  const apng2 = makeSyntheticApng({ extraBytes: 24 });

  await withTempRepo(async (repoDir) => {
    const srcDir = await fs.mkdtemp(path.join(os.tmpdir(), "cat-emoji-anim-src-"));
    try {
      // Base64 动态 WebP & APNG
      const resB64Webp = await importEmojiImage({
        repoDir,
        dataBase64: animWebp.toString("base64"),
        fileName: "anim-b64.webp",
        convertToWebp: true,
      });
      assert.equal(resB64Webp.convertedFrom, null);
      assert.equal(resB64Webp.emoji.file, "packs/custom/anim-b64.webp");
      assert.deepEqual(await fs.readFile(path.join(repoDir, resB64Webp.emoji.file)), animWebp);

      const resB64Apng = await importEmojiImage({
        repoDir,
        dataBase64: apng1.toString("base64"),
        fileName: "anim-b64.png",
        convertToWebp: true,
      });
      assert.equal(resB64Apng.convertedFrom, null);
      assert.equal(resB64Apng.emoji.file, "packs/custom/anim-b64.png");
      assert.deepEqual(await fs.readFile(path.join(repoDir, resB64Apng.emoji.file)), apng1);

      // sourcePath 动态 WebP & APNG
      const webpFile = path.join(srcDir, "anim-src.webp");
      const apngFile = path.join(srcDir, "anim-src.png");
      await fs.writeFile(webpFile, animWebp2);
      await fs.writeFile(apngFile, apng2);

      const resSrcWebp = await importEmojiImage({
        repoDir,
        sourcePath: webpFile,
        convertToWebp: true,
      });
      assert.equal(resSrcWebp.convertedFrom, null);
      assert.equal(resSrcWebp.emoji.file, "packs/custom/anim-src.webp");
      assert.deepEqual(await fs.readFile(path.join(repoDir, resSrcWebp.emoji.file)), animWebp2);

      const resSrcApng = await importEmojiImage({
        repoDir,
        sourcePath: apngFile,
        convertToWebp: true,
      });
      assert.equal(resSrcApng.convertedFrom, null);
      assert.equal(resSrcApng.emoji.file, "packs/custom/anim-src.png");
      assert.deepEqual(await fs.readFile(path.join(repoDir, resSrcApng.emoji.file)), apng2);
    } finally {
      await fs.rm(srcDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

test("H-03 超限动图（GIF / APNG / 动态 WebP > 720 KiB）即使开启 convertToWebp 也被拒绝", async () => {
  await withTempRepo(async (repoDir) => {
    const srcDir = await fs.mkdtemp(path.join(os.tmpdir(), "cat-emoji-big-anim-"));
    try {
      const bigGif = Buffer.concat([TINY_GIF_HEADER, Buffer.alloc(MAX_IMAGE_BYTES + 1024, 0)]);
      const bigApng = makeSyntheticApng({ extraBytes: MAX_IMAGE_BYTES + 1024 });
      const bigAnimWebp = makeAnimatedWebp({ mode: "vp8x", extraBytes: MAX_IMAGE_BYTES + 1024 });

      const gifPath = path.join(srcDir, "big.gif");
      const apngPath = path.join(srcDir, "big.png");
      const webpPath = path.join(srcDir, "big.webp");
      await fs.writeFile(gifPath, bigGif);
      await fs.writeFile(apngPath, bigApng);
      await fs.writeFile(webpPath, bigAnimWebp);

      for (const p of [gifPath, apngPath, webpPath]) {
        await assert.rejects(
          () => importEmojiImage({ repoDir, sourcePath: p, convertToWebp: true }),
          /动图.*体积过大|720 KiB/
        );
      }
    } finally {
      await fs.rm(srcDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

test("H-04 安全拦截：UNC / 设备路径在 fs.stat 之前被拒绝", async () => {
  await withTempRepo(async (repoDir) => {
    const badPaths = [
      "\\\\evil\\share\\a.png",
      "//evil/share/a.png",
      "\\\\?\\C:\\a.png",
      "//./pipe/foo",
    ];
    for (const badPath of badPaths) {
      await assert.rejects(
        () => importEmojiImage({ repoDir, sourcePath: badPath, hideFsDetails: true }),
        /网络共享|UNC|设备路径/
      );
    }
  });
});

test("H-04 hideFsDetails=true 对缺失文件、目录、0 字节文件与损坏 Magic Bytes 返回完全一致的通用错误", async () => {
  await withTempRepo(async (repoDir) => {
    const srcDir = await fs.mkdtemp(path.join(os.tmpdir(), "cat-emoji-oracle-"));
    try {
      const missingFile = path.join(srcDir, "does-not-exist.png");
      const dirPath = path.join(srcDir, "a-dir");
      const emptyFile = path.join(srcDir, "empty.png");
      const badMagicFile = path.join(srcDir, "not-image.png");
      await fs.mkdir(dirPath);
      await fs.writeFile(emptyFile, Buffer.alloc(0));
      await fs.writeFile(badMagicFile, Buffer.from("plain text pretending to be png"));

      for (const target of [missingFile, dirPath, emptyFile, badMagicFile]) {
        await assert.rejects(
          () => importEmojiImage({ repoDir, sourcePath: target, hideFsDetails: true }),
          (err) => {
            assert.equal(err.message, UNIFORM_SOURCE_READ_ERROR);
            return true;
          }
        );
      }
    } finally {
      await fs.rm(srcDir, { recursive: true, force: true }).catch(() => {});
    }
  });
});

test("M-03 以 .. 开头的文件名（..cat.png）可安全导入仓库内", async () => {
  await withTempRepo(async (repoDir) => {
    const res = await importEmojiImage({
      repoDir,
      dataBase64: TINY_PNG.toString("base64"),
      fileName: "..cat.png",
      convertToWebp: false,
      caption: "点点猫",
    });
    assert.equal(res.emoji.file, "packs/custom/cat.png");
    assert.equal(res.emoji.id, "cat");
    assert.deepEqual(await fs.readFile(path.join(repoDir, res.emoji.file)), TINY_PNG);
  });
});

test("安全拦截：伪造 Magic Bytes 的 .png 文件被拒绝且不落盘", async () => {
  await withTempRepo(async (repoDir) => {
    const fakeBase64 = Buffer.from("this is plain text pretending to be png").toString("base64");
    await assert.rejects(
      () =>
        importEmojiImage({
          repoDir,
          dataBase64: `data:image/png;base64,${fakeBase64}`,
          fileName: "spoofed.png",
        }),
      /Magic Bytes|不支持|损坏/
    );
    await assert.rejects(() => fs.access(path.join(repoDir, "packs")));
  });
});

test("体积限制：超过 720 KiB（关闭转码）及超过 Base64 上限均被拦截并提示上限", async () => {
  await withTempRepo(async (repoDir) => {
    const oversized = Buffer.concat([TINY_PNG, Buffer.alloc(MAX_IMAGE_BYTES + 1024, 0x41)]);
    await assert.rejects(
      () =>
        importEmojiImage({
          repoDir,
          dataBase64: oversized.toString("base64"),
          fileName: "huge.png",
          convertToWebp: false,
        }),
      /720 KiB|体积过大/
    );

    // 即使开启 convertToWebp，超过 MAX_BASE64_CHARS (1,600,000 chars) 的 Base64 也在解码前被拦截
    const hugeBase64 = Buffer.concat([TINY_PNG, Buffer.alloc(1_250_000, 0x41)]).toString("base64");
    await assert.rejects(
      () =>
        importEmojiImage({
          repoDir,
          dataBase64: hugeBase64,
          fileName: "huge-b64.png",
          convertToWebp: true,
        }),
      /720 KiB|体积过大/
    );
  });
});

test("重复检测：拦截重复 SHA-256 并在错误消息中包含已存在 id 与 caption", async () => {
  await withTempRepo(async (repoDir) => {
    const first = await importEmojiImage({
      repoDir,
      dataBase64: TINY_PNG.toString("base64"),
      fileName: "first-cat.png",
      caption: "第一只猫猫",
      convertToWebp: false,
    });

    await assert.rejects(
      () =>
        importEmojiImage({
          repoDir,
          dataBase64: TINY_PNG.toString("base64"),
          fileName: "duplicate-cat.png",
          caption: "想混进来的猫猫",
          convertToWebp: false,
        }),
      (err) => {
        assert.match(err.message, /重复/);
        assert.ok(err.message.includes(first.emoji.id), `错误信息应包含 id: ${err.message}`);
        assert.ok(err.message.includes("第一只猫猫"), `错误信息应包含 caption: ${err.message}`);
        return true;
      }
    );
  });
});

test("L-01 allowDuplicate: true 放行重复图片，第 3 张保留 ${packId}- 前缀生成 custom-twin-2", async () => {
  await withTempRepo(async (repoDir) => {
    const first = await importEmojiImage({
      repoDir,
      dataBase64: TINY_PNG.toString("base64"),
      fileName: "twin.png",
      caption: "双胞胎一号",
      convertToWebp: false,
    });
    const second = await importEmojiImage({
      repoDir,
      dataBase64: TINY_PNG.toString("base64"),
      fileName: "twin.png",
      caption: "双胞胎二号",
      convertToWebp: false,
      allowDuplicate: true,
    });
    const third = await importEmojiImage({
      repoDir,
      dataBase64: TINY_PNG.toString("base64"),
      fileName: "twin.png",
      caption: "双胞胎三号",
      convertToWebp: false,
      allowDuplicate: true,
    });

    assert.equal(first.emoji.file, "packs/custom/twin.png");
    assert.equal(second.emoji.file, "packs/custom/twin-2.png");
    assert.equal(third.emoji.file, "packs/custom/twin-3.png");
    assert.equal(first.emoji.id, "twin");
    assert.equal(second.emoji.id, "custom-twin");
    assert.equal(third.emoji.id, "custom-twin-2");
    assert.equal(third.repo.catalog.length, 3);
  });
});

test("新建套系自动写入 packs[] 并包含 packName", async () => {
  await withTempRepo(
    async (repoDir) => {
      const res = await importEmojiImage({
        repoDir,
        dataBase64: TINY_WEBP.toString("base64"),
        fileName: "wave.webp",
        pack: "star-new",
        packName: "星空新作",
        caption: "挥手",
      });

      assert.equal(res.emoji.pack, "star-new");
      const manifest = JSON.parse(await fs.readFile(path.join(repoDir, "manifest.json"), "utf8"));
      assert.equal(manifest.extraField, "keep-me");
      assert.equal(manifest.packs.length, 2);
      assert.deepEqual(manifest.packs[1], {
        id: "star-new",
        name: "星空新作",
        description: "",
      });
    },
    {
      schemaVersion: 2,
      extraField: "keep-me",
      packs: [{ id: "existing", name: "已有套系", description: "原描述" }],
      emojis: [],
    }
  );
});

test("损坏 manifest.json 保护：拒绝写入且不在 packs/ 下遗留新图片", async () => {
  const brokenJson = '{ "schemaVersion": 2, "emojis": [ broken';
  await withTempRepo(async (repoDir) => {
    await assert.rejects(
      () =>
        importEmojiImage({
          repoDir,
          dataBase64: TINY_PNG.toString("base64"),
          fileName: "orphan.png",
          pack: "safe-pack",
          convertToWebp: false,
        }),
      /JSON 语法错误|manifest\.json/
    );

    const afterManifest = await fs.readFile(path.join(repoDir, "manifest.json"), "utf8");
    assert.equal(afterManifest, brokenJson);
    await assert.rejects(() => fs.access(path.join(repoDir, "packs")));
  }, brokenJson);
});

test("参数校验：缺少输入源与套系路径穿越均被拒绝", async () => {
  await withTempRepo(async (repoDir) => {
    await assert.rejects(
      () => importEmojiImage({ repoDir }),
      /dataBase64|sourcePath/
    );
    await assert.rejects(
      () =>
        importEmojiImage({
          repoDir,
          dataBase64: TINY_PNG.toString("base64"),
          fileName: "evil.png",
          pack: "../outside",
          convertToWebp: false,
        }),
      /危险路径|非法/
    );
  });
});
