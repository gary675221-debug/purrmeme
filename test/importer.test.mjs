import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { detectImageFormat, importEmojiImage } from "../src/importer.mjs";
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

// 最小合法 GIF89a 文件头（用于 Magic Bytes 检测）
const TINY_GIF_HEADER = Buffer.from("GIF89a\x01\x00\x01\x00\x80\x00\x00\x00\x00\x00\xff\xff\xff!", "binary");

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

test("Base64 PNG 导入：支持带 data URI 前缀与纯 base64", async () => {
  await withTempRepo(async (repoDir) => {
    const res1 = await importEmojiImage({
      repoDir,
      dataBase64: `data:image/png;base64,${TINY_PNG.toString("base64")}`,
      fileName: "开心猫猫.png",
      caption: "开心贴贴",
      mood: "开心、撒娇",
      tags: "开心,贴贴 治愈",
    });

    assert.equal(res1.convertedFrom, null);
    assert.equal(res1.emoji.pack, "custom");
    assert.equal(res1.emoji.file, "packs/custom/开心猫猫.png");
    assert.equal(res1.emoji.caption, "开心贴贴");
    assert.equal(res1.emoji.mood, "开心、撒娇");
    assert.deepEqual(res1.emoji.tags, ["开心", "贴贴", "治愈"]);
    assert.ok(res1.dataUri.startsWith("data:image/png;base64,"));
    assert.ok(res1.emoji.sha256);

    const diskBuf = await fs.readFile(path.join(repoDir, res1.emoji.file));
    assert.deepEqual(diskBuf, TINY_PNG);

    // 另一张不同字节的纯 base64 PNG（追加 PNG 尾部注释字节不影响 magic bytes）
    const altPng = Buffer.concat([TINY_PNG, Buffer.from("alt")]);
    const res2 = await importEmojiImage({
      repoDir,
      dataBase64: altPng.toString("base64"),
      fileName: "plain-cat.png",
    });
    assert.equal(res2.emoji.file, "packs/custom/plain-cat.png");
    assert.equal(res2.emoji.caption, "plain-cat");
    assert.deepEqual(res2.emoji.tags, ["plain-cat"]);
    assert.equal(res2.repo.catalog.length, 2);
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

test("sourcePath 导入：支持关闭自动转码与默认路径导入", async () => {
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

      // 默认路径导入（环境有 Pillow/ffmpeg 时会转为 WebP，否则保持原 PNG）
      const srcFile2 = path.join(srcDir, "auto-cat.png");
      await fs.writeFile(srcFile2, Buffer.concat([TINY_PNG, Buffer.from("auto")]));
      const resAuto = await importEmojiImage({
        repoDir,
        sourcePath: srcFile2,
        caption: "自动导入猫猫",
      });
      assert.ok(
        (resAuto.emoji.file.endsWith(".webp") && resAuto.convertedFrom === ".png") ||
          (resAuto.emoji.file.endsWith(".png") && resAuto.convertedFrom === null)
      );
      assert.ok(resAuto.dataUri.startsWith("data:image/"));
      const written = await fs.readFile(path.join(repoDir, resAuto.emoji.file));
      assert.ok(detectImageFormat(written));
    } finally {
      await fs.rm(srcDir, { recursive: true, force: true }).catch(() => {});
    }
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

test("体积限制：超过 720 KiB 被拦截并提示上限", async () => {
  await withTempRepo(async (repoDir) => {
    const oversized = Buffer.concat([TINY_PNG, Buffer.alloc(MAX_IMAGE_BYTES + 1024, 0x41)]);
    await assert.rejects(
      () =>
        importEmojiImage({
          repoDir,
          dataBase64: oversized.toString("base64"),
          fileName: "huge.png",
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
    });

    await assert.rejects(
      () =>
        importEmojiImage({
          repoDir,
          dataBase64: TINY_PNG.toString("base64"),
          fileName: "duplicate-cat.png",
          caption: "想混进来的猫猫",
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

test("allowDuplicate: true 放行重复图片并生成不冲突的文件名与 id", async () => {
  await withTempRepo(async (repoDir) => {
    const first = await importEmojiImage({
      repoDir,
      dataBase64: TINY_PNG.toString("base64"),
      fileName: "twin.png",
      caption: "双胞胎一号",
    });
    const second = await importEmojiImage({
      repoDir,
      dataBase64: TINY_PNG.toString("base64"),
      fileName: "twin.png",
      caption: "双胞胎二号",
      allowDuplicate: true,
    });

    assert.notEqual(second.emoji.file, first.emoji.file);
    assert.notEqual(second.emoji.id, first.emoji.id);
    assert.equal(first.emoji.file, "packs/custom/twin.png");
    assert.equal(second.emoji.file, "packs/custom/twin-2.png");
    assert.equal(second.emoji.id, "custom-twin");
    assert.equal(second.repo.catalog.length, 2);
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
        }),
      /JSON 语法错误|manifest\.json/
    );

    // 原损坏文件未被覆写
    const afterManifest = await fs.readFile(path.join(repoDir, "manifest.json"), "utf8");
    assert.equal(afterManifest, brokenJson);

    // packs/ 下没有创建或遗留图片文件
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
        }),
      /危险路径|非法/
    );
  });
});
