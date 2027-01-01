import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  IMAGE_MIME,
  MAX_IMAGE_BYTES,
  atomicWriteFile,
  expandUserPath,
  invalidateRepoCache,
  isUncOrDevicePath,
  loadRepo,
  stripPublic,
  validateRepoDir,
  withWriteQueue,
} from "./repo.mjs";

const execFileAsync = promisify(execFile);

const MAX_WEBP_SIDE = 400;
const WEBP_QUALITY = 82;
const MAX_SOURCE_FILE_BYTES = 20 * 1024 * 1024; // 20 MiB 防 OOM
const MAX_BASE64_CHARS = 1_600_000; // 约 1.2 MiB 二进制输入上限（实际单图上限 720 KiB）
const ENCODER_PROBE_TIMEOUT_MS = 4000;
const ENCODER_CONVERT_TIMEOUT_MS = 15000;
const DATA_URI_RE = /^data:([^;,]+);base64,([\s\S]*)$/i;
const BASE64_BODY_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

const UNIFORM_SOURCE_READ_ERROR =
  "无法读取指定的本地图片文件（文件不存在、无权限或非有效图片）。";
const PILLOW_PROBE_SCRIPT =
  "import sys; from PIL import features; sys.exit(0 if features.check('webp') else 1)";

const PILLOW_CONVERT_SCRIPT = [
  "import sys",
  "from PIL import Image, ImageOps",
  "Image.MAX_IMAGE_PIXELS = 25_000_000",
  "src, dst, max_side, quality = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])",
  "resample = getattr(Image, 'Resampling', Image).LANCZOS",
  "with Image.open(src) as im:",
  "    if getattr(im, 'is_animated', False) or getattr(im, 'n_frames', 1) > 1:",
  "        sys.exit(2)",
  "    im = ImageOps.exif_transpose(im)",
  "    has_alpha = im.mode in ('RGBA', 'LA') or (im.mode == 'P' and 'transparency' in im.info)",
  "    im = im.convert('RGBA' if has_alpha else 'RGB')",
  "    if max(im.size) > max_side:",
  "        im.thumbnail((max_side, max_side), resample)",
  "    im.save(dst, format='WEBP', quality=quality, method=4)",
].join("\n");

const MIME_TO_EXT = new Map([
  ["image/png", ".png"],
  ["image/jpeg", ".jpg"],
  ["image/jpg", ".jpg"],
  ["image/gif", ".gif"],
  ["image/webp", ".webp"],
]);

let cachedWebpEncoder = undefined;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------
// Magic Bytes 格式检测
// ---------------------------------------------------------------------------

export function detectImageFormat(buffer) {
  if (!buffer || !(buffer instanceof Uint8Array)) return null;
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 3) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { ext: ".png", mime: IMAGE_MIME.get(".png") || "image/png" };
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { ext: ".jpg", mime: IMAGE_MIME.get(".jpg") || "image/jpeg" };
  }

  // GIF: GIF87a / GIF89a
  if (buf.length >= 6) {
    const header = buf.subarray(0, 6).toString("ascii");
    if (header === "GIF87a" || header === "GIF89a") {
      return { ext: ".gif", mime: IMAGE_MIME.get(".gif") || "image/gif" };
    }
  }

  // WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { ext: ".webp", mime: IMAGE_MIME.get(".webp") || "image/webp" };
  }

  return null;
}

export function isAnimatedImageBuffer(buffer) {
  if (!buffer || !(buffer instanceof Uint8Array)) return false;
  const buf = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  if (buf.length < 6) return false;

  // GIF: GIF87a / GIF89a
  const gifHeader = buf.subarray(0, 6).toString("ascii");
  if (gifHeader === "GIF87a" || gifHeader === "GIF89a") {
    return true;
  }

  // Animated WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    let offset = 12;
    while (offset + 8 <= buf.length) {
      const fourcc = buf.subarray(offset, offset + 4).toString("ascii");
      const len = buf.readUInt32LE(offset + 4);
      if (fourcc === "ANIM" || fourcc === "ANMF") return true;
      if (fourcc === "VP8X" && len >= 1 && offset + 9 <= buf.length && (buf[offset + 8] & 0x02) !== 0) {
        return true;
      }
      const nextOffset = offset + 8 + len + (len & 1);
      if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset || nextOffset > buf.length) {
        break;
      }
      offset = nextOffset;
    }
    return false;
  }

  // APNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    let offset = 8;
    while (offset + 8 <= buf.length) {
      const len = buf.readUInt32BE(offset);
      const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
      if (type === "acTL") return true;
      if (type === "IDAT" || type === "IEND") return false;
      const nextOffset = offset + 12 + len;
      if (!Number.isSafeInteger(nextOffset) || nextOffset <= offset || nextOffset > buf.length) {
        break;
      }
      offset = nextOffset;
    }
    return false;
  }

  return false;
}

// ---------------------------------------------------------------------------
// 路径、命名与数据校验工具
// ---------------------------------------------------------------------------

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

function formatKiB(bytes) {
  return (bytes / 1024).toFixed(1).replace(/\.0$/, "");
}

function sanitizePackId(rawPack) {
  if (rawPack === undefined || rawPack === null) return "custom";
  const raw = String(rawPack).trim();
  if (!raw) return "custom";
  if (raw.includes("\0") || /(^|[\\/])\.\.([\\/]|$)/.test(raw)) {
    throw new Error(`非法的套系 ID（包含危险路径字符）：${raw}`);
  }
  const slug = raw
    .toLowerCase()
    .replace(/\.\.+/g, "")
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (!slug || slug === "." || slug === "..") return "custom";
  return WINDOWS_RESERVED_NAME_RE.test(slug) ? `pack-${slug}` : slug;
}

function extractDisplayStem(fileName) {
  const raw = String(fileName ?? "").trim();
  if (!raw) return "";
  const base = path.posix.basename(raw.replace(/\\/g, "/"));
  return base.replace(/\.[^.]+$/, "").trim();
}

function sanitizeFileStem(displayStem) {
  const slug = String(displayStem ?? "")
    .trim()
    .toLowerCase()
    .replace(/\.\.+/g, "")
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (!slug) return "emoji";
  return WINDOWS_RESERVED_NAME_RE.test(slug) ? `img-${slug}` : slug;
}

function normalizeTags(raw, fallbackCaption = "") {
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(/[,，、\s]+/)
      : [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    const tag = String(item ?? "").trim();
    if (tag && !seen.has(tag.toLowerCase())) {
      seen.add(tag.toLowerCase());
      out.push(tag);
    }
  }
  if (out.length === 0 && fallbackCaption) out.push(fallbackCaption);
  return out;
}

function decodeImageBase64(dataBase64) {
  if (typeof dataBase64 !== "string") {
    throw new Error("图片 Base64 数据必须是字符串。");
  }
  const trimmed = dataBase64.trim();
  if (!trimmed) {
    throw new Error("图片 Base64 数据不能为空。");
  }
  if (trimmed.length > MAX_BASE64_CHARS) {
    throw new Error(
      `图片体积过大（Base64 超过上限），请将图片压缩至 <= ${formatKiB(MAX_IMAGE_BYTES)} KiB 后再导入。`
    );
  }

  let mimeHint = "";
  let body = trimmed;
  const match = DATA_URI_RE.exec(trimmed);
  if (match) {
    mimeHint = match[1].trim().toLowerCase();
    body = match[2];
  }

  const compact = body.replace(/\s+/g, "");
  if (!compact) {
    throw new Error("图片 Base64 数据为空。");
  }
  if (compact.length % 4 === 1 || !BASE64_BODY_RE.test(compact)) {
    throw new Error("图片 Base64 数据格式无效。");
  }

  const buffer = Buffer.from(compact, "base64");
  if (buffer.length === 0) {
    throw new Error("图片 Base64 解码结果为空。");
  }
  return { buffer, mimeHint };
}

async function readSourceImage(sourcePath, { hideFsDetails = false } = {}) {
  if (typeof sourcePath !== "string") {
    throw new Error("图片源路径必须是字符串。");
  }
  const expanded = expandUserPath(sourcePath);
  if (!expanded) {
    throw new Error("图片源路径不能为空。");
  }
  if (isUncOrDevicePath(expanded)) {
    throw new Error("拒绝从网络共享（UNC）或设备路径导入图片。");
  }
  if (!path.isAbsolute(expanded)) {
    throw new Error(`图片源路径必须是绝对路径：${expanded}`);
  }
  const resolved = path.resolve(expanded);
  let stat;
  try {
    stat = await fs.stat(resolved);
  } catch {
    throw new Error(hideFsDetails ? UNIFORM_SOURCE_READ_ERROR : `图片源文件不存在或无法访问：${resolved}`);
  }
  if (!stat.isFile()) {
    throw new Error(hideFsDetails ? UNIFORM_SOURCE_READ_ERROR : `图片源路径不是普通文件：${resolved}`);
  }
  if (stat.size === 0) {
    throw new Error(hideFsDetails ? UNIFORM_SOURCE_READ_ERROR : `图片源文件为空：${resolved}`);
  }
  if (stat.size > MAX_SOURCE_FILE_BYTES) {
    throw new Error(
      hideFsDetails
        ? UNIFORM_SOURCE_READ_ERROR
        : `源文件体积过大（${(stat.size / (1024 * 1024)).toFixed(1)} MiB），超过 20 MiB 导入上限，请先压缩后再导入。`
    );
  }
  let buffer;
  try {
    buffer = await fs.readFile(resolved);
  } catch {
    throw new Error(hideFsDetails ? UNIFORM_SOURCE_READ_ERROR : `图片源文件不存在或无法访问：${resolved}`);
  }
  if (buffer.length === 0) {
    throw new Error(hideFsDetails ? UNIFORM_SOURCE_READ_ERROR : `图片源文件为空：${resolved}`);
  }
  return { buffer, fileName: path.basename(resolved) };
}

async function pathExists(targetPath) {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function atomicWriteBinary(filePath, buffer) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  let renamed = false;
  try {
    await fs.writeFile(tmpPath, buffer);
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

async function readManifestStrict(manifestPath) {
  let raw;
  try {
    raw = await fs.readFile(manifestPath, "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return { missing: true, value: null };
    throw new Error(`读取 manifest.json 失败，已中止导入：${err?.message || manifestPath}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new Error(
      `manifest.json 当前存在 JSON 语法错误，已拒绝导入以保护原有数据；请先修复 manifest.json 后重试（${err?.message || err}）。`
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("manifest.json 根节点必须是 JSON 对象，已拒绝导入以保护原有数据。");
  }
  return { missing: false, value: parsed };
}

// ---------------------------------------------------------------------------
// 可选 WebP 自动压缩转换（Python Pillow / ffmpeg）
// ---------------------------------------------------------------------------

export function resetEncoderCacheForTest() {
  cachedWebpEncoder = undefined;
}

export async function probeWebpEncoder() {
  if (cachedWebpEncoder) return cachedWebpEncoder;

  const pythonCandidates =
    process.platform === "win32"
      ? [
          { cmd: "python", prefixArgs: [] },
          { cmd: "py", prefixArgs: ["-3"] },
          { cmd: "python3", prefixArgs: [] },
        ]
      : [
          { cmd: "python3", prefixArgs: [] },
          { cmd: "python", prefixArgs: [] },
        ];

  for (const cand of pythonCandidates) {
    try {
      await execFileAsync(cand.cmd, [...cand.prefixArgs, "-c", PILLOW_PROBE_SCRIPT], {
        timeout: ENCODER_PROBE_TIMEOUT_MS,
        windowsHide: true,
        env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
      });
      cachedWebpEncoder = { type: "pillow", cmd: cand.cmd, prefixArgs: cand.prefixArgs };
      return cachedWebpEncoder;
    } catch {
      // 继续尝试下一个候选
    }
  }

  try {
    const { stdout } = await execFileAsync("ffmpeg", ["-hide_banner", "-encoders"], {
      timeout: ENCODER_PROBE_TIMEOUT_MS,
      windowsHide: true,
    });
    if (/\blibwebp\b/.test(String(stdout || ""))) {
      cachedWebpEncoder = { type: "ffmpeg", cmd: "ffmpeg", prefixArgs: [] };
      return cachedWebpEncoder;
    }
  } catch {
    // ignore
  }
  return null;
}

async function tryConvertToWebp(buffer, detected) {
  const encoder = await probeWebpEncoder();
  if (!encoder) return { encoderAvailable: false, converted: false, buffer, detected };

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "cat-emoji-import-"));
  const inputPath = path.join(tmpDir, `input${detected.ext}`);
  const outputPath = path.join(tmpDir, "output.webp");
  try {
    await fs.writeFile(inputPath, buffer);
    if (encoder.type === "pillow") {
      await execFileAsync(
        encoder.cmd,
        [...encoder.prefixArgs, "-c", PILLOW_CONVERT_SCRIPT, inputPath, outputPath, String(MAX_WEBP_SIDE), String(WEBP_QUALITY)],
        {
          timeout: ENCODER_CONVERT_TIMEOUT_MS,
          windowsHide: true,
          env: { ...process.env, PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
        }
      );
    } else {
      await execFileAsync(
        encoder.cmd,
        [
          "-y",
          "-loglevel",
          "error",
          "-i",
          inputPath,
          "-vf",
          `scale='min(${MAX_WEBP_SIDE},iw)':'min(${MAX_WEBP_SIDE},ih)':force_original_aspect_ratio=decrease`,
          "-c:v",
          "libwebp",
          "-quality",
          String(WEBP_QUALITY),
          outputPath,
        ],
        { timeout: ENCODER_CONVERT_TIMEOUT_MS, windowsHide: true }
      );
    }

    const outBuf = await fs.readFile(outputPath);
    const outFmt = detectImageFormat(outBuf);
    if (!outFmt || outFmt.ext !== ".webp") {
      return { encoderAvailable: true, converted: false, buffer, detected };
    }

    const origOversized = buffer.length > MAX_IMAGE_BYTES;
    const isSmaller = outBuf.length < buffer.length;
    const shouldAdopt =
      origOversized
        ? isSmaller || outBuf.length <= MAX_IMAGE_BYTES
        : isSmaller || (detected.ext !== ".webp" && outBuf.length <= MAX_IMAGE_BYTES);

    if (shouldAdopt) {
      return { encoderAvailable: true, converted: true, buffer: outBuf, detected: outFmt };
    }
    return { encoderAvailable: true, converted: false, buffer, detected };
  } catch {
    return { encoderAvailable: true, converted: false, buffer, detected };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// 主导入流程
// ---------------------------------------------------------------------------

async function findDuplicateEntry(repo, targetSha256, targetSizeBytes) {
  const needle = targetSha256.toLowerCase();
  for (const entry of repo.catalog) {
    if (entry.sha256 && entry.sha256.toLowerCase() === needle) return entry;
    if (entry.sizeBytes === targetSizeBytes) {
      try {
        const buf = await fs.readFile(entry.fullPath);
        const diskHash = crypto.createHash("sha256").update(buf).digest("hex");
        if (diskHash === needle) return entry;
      } catch {
        // 读取失败的条目跳过，避免阻塞导入
      }
    }
  }
  return null;
}

export async function importEmojiImage({
  repoDir,
  dataBase64,
  fileName,
  sourcePath,
  pack,
  packName,
  caption,
  mood,
  tags,
  convertToWebp = true,
  allowDuplicate = false,
  hideFsDetails = false,
} = {}) {
  const hasBase64 = dataBase64 !== undefined && dataBase64 !== null && String(dataBase64).trim() !== "";
  const hasSourcePath = sourcePath !== undefined && sourcePath !== null && String(sourcePath).trim() !== "";

  if (!hasBase64 && !hasSourcePath) {
    throw new Error("请提供图片数据（dataBase64）或本机图片路径（sourcePath）。");
  }

  const fromSourcePath = !hasBase64 && hasSourcePath;
  let buffer;
  let resolvedFileName = typeof fileName === "string" ? fileName.trim() : "";

  if (hasBase64) {
    const decoded = decodeImageBase64(dataBase64);
    buffer = decoded.buffer;
    if (!resolvedFileName && decoded.mimeHint) {
      const hintExt = MIME_TO_EXT.get(decoded.mimeHint) || "";
      if (hintExt) resolvedFileName = `emoji${hintExt}`;
    }
  } else {
    const loaded = await readSourceImage(sourcePath, { hideFsDetails });
    buffer = loaded.buffer;
    if (!resolvedFileName) resolvedFileName = loaded.fileName;
  }

  let detected = detectImageFormat(buffer);
  if (!detected) {
    throw new Error(
      fromSourcePath && hideFsDetails
        ? UNIFORM_SOURCE_READ_ERROR
        : "不支持或已损坏的图片格式：Magic Bytes 校验失败（仅支持 PNG、JPEG、GIF、WebP）。"
    );
  }

  const isAnimated = isAnimatedImageBuffer(buffer);
  if (isAnimated && buffer.length > MAX_IMAGE_BYTES) {
    throw new Error(
      `动图（GIF/APNG/动态WebP）体积过大（${formatKiB(buffer.length)} KiB），超过 ${formatKiB(MAX_IMAGE_BYTES)} KiB 上限，请压缩后再导入。`
    );
  }

  let convertedFrom = null;
  if (
    convertToWebp !== false &&
    !isAnimated &&
    (detected.ext !== ".webp" || buffer.length > MAX_IMAGE_BYTES)
  ) {
    const conv = await tryConvertToWebp(buffer, detected);
    if (conv.converted) {
      convertedFrom = detected.ext;
      buffer = conv.buffer;
      detected = conv.detected;
    } else if (!conv.encoderAvailable && buffer.length > MAX_IMAGE_BYTES) {
      throw new Error(
        `图片体积为 ${formatKiB(buffer.length)} KiB，超过 ${formatKiB(MAX_IMAGE_BYTES)} KiB 上限，且未检测到可用的 WebP 编码器（Python Pillow / ffmpeg）。请先将图片压缩至最长边 <= ${MAX_WEBP_SIDE}px 的 WebP 后再导入。`
      );
    }
  }

  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new Error(
      `图片体积过大（${formatKiB(buffer.length)} KiB），超过 ${formatKiB(MAX_IMAGE_BYTES)} KiB 上限，请先压缩后再导入。`
    );
  }

  const realRepoDir = await validateRepoDir(repoDir);
  const sha256 = crypto.createHash("sha256").update(buffer).digest("hex");
  const packId = sanitizePackId(pack);
  const cleanPackName = typeof packName === "string" ? packName.trim() : "";
  const displayStem = extractDisplayStem(resolvedFileName);
  const safeStem = sanitizeFileStem(displayStem);
  const rawCaption = typeof caption === "string" ? caption.trim() : "";
  const finalMood = typeof mood === "string" ? mood.trim() : "";

  let finalId = "";

  await withWriteQueue(realRepoDir, async () => {
    const manifestPath = path.join(realRepoDir, "manifest.json");
    // 严格先校验 manifest.json：若 JSON 损坏则立刻中止，绝不落盘图片或覆写原文件
    const manifestRes = await readManifestStrict(manifestPath);
    const repo = await loadRepo(realRepoDir, { forceRefresh: false, computeHashes: false });

    if (!allowDuplicate) {
      const dup = await findDuplicateEntry(repo, sha256, buffer.length);
      if (dup) {
        throw new Error(
          `检测到重复图片（SHA-256 相同），已存在表情包「${dup.caption || dup.id}」（id: ${dup.id}，file: ${dup.file}）。`
        );
      }
    }

    const rawObj = manifestRes.value || {};
    const usesItemsKey = !Array.isArray(rawObj.emojis) && Array.isArray(rawObj.items);
    const existingList = usesItemsKey ? rawObj.items : Array.isArray(rawObj.emojis) ? rawObj.emojis : [];

    const usedRelPaths = new Set(repo.catalog.map((e) => String(e.file || "").toLowerCase()));
    const usedIds = new Set(repo.catalog.map((e) => String(e.id || "").toLowerCase()));
    for (const item of existingList) {
      if (item && typeof item.id === "string" && item.id.trim()) {
        usedIds.add(item.id.trim().toLowerCase());
      }
    }

    const packDir = path.resolve(realRepoDir, "packs", packId);
    if (!isInsideRoot(realRepoDir, packDir)) {
      throw new Error(`目标套系目录越界，已拒绝写入：packs/${packId}`);
    }

    let fileIndex = 1;
    let finalFileName = "";
    let relPath = "";
    let targetFullPath = "";
    while (true) {
      const candidateStem = fileIndex === 1 ? safeStem : `${safeStem}-${fileIndex}`;
      finalFileName = `${candidateStem}${detected.ext}`;
      relPath = `packs/${packId}/${finalFileName}`;
      targetFullPath = path.resolve(realRepoDir, relPath);
      if (!isInsideRoot(realRepoDir, targetFullPath)) {
        throw new Error(`目标文件路径越界，已拒绝写入：${relPath}`);
      }
      const exists = await pathExists(targetFullPath);
      if (!usedRelPaths.has(relPath.toLowerCase()) && !exists) break;
      fileIndex += 1;
    }

    let candidateId = safeStem;
    if (usedIds.has(candidateId.toLowerCase())) {
      candidateId = `${packId}-${safeStem}`;
    }
    let idSuffix = 2;
    while (usedIds.has(candidateId.toLowerCase())) {
      candidateId = `${packId}-${safeStem}-${idSuffix++}`;
    }
    finalId = candidateId;

    const finalCaption = rawCaption || displayStem || finalId;
    const finalTags = normalizeTags(tags, finalCaption);

    const packDirExisted = await pathExists(packDir);
    await fs.mkdir(packDir, { recursive: true });
    const realPackDir = await fs.realpath(packDir);
    if (!isInsideRoot(realRepoDir, realPackDir)) {
      if (!packDirExisted) await fs.rmdir(packDir).catch(() => {});
      throw new Error(`拒绝通过符号链接写入仓库目录之外的目录：packs/${packId}`);
    }
    const safeImagePath = path.join(realPackDir, finalFileName);
    if (!isInsideRoot(realRepoDir, safeImagePath)) {
      if (!packDirExisted) await fs.rmdir(packDir).catch(() => {});
      throw new Error(`目标文件路径越界，已拒绝写入：${relPath}`);
    }

    let wroteImagePath = null;
    try {
      await atomicWriteBinary(safeImagePath, buffer);
      wroteImagePath = safeImagePath;

      const newItem = {
        id: finalId,
        pack: packId,
        file: relPath,
        caption: finalCaption,
        mood: finalMood,
        tags: finalTags,
        sizeBytes: buffer.length,
        sha256,
      };

      const nextList = [...existingList, newItem];
      const existingPacks = Array.isArray(rawObj.packs) ? rawObj.packs.map((p) => ({ ...p })) : [];
      const hasPack = existingPacks.some(
        (p) => p && typeof p.id === "string" && p.id.trim().toLowerCase() === packId.toLowerCase()
      );
      if (!hasPack) {
        existingPacks.push({
          id: packId,
          name: cleanPackName || packId,
          description: "",
        });
      }

      const nextManifest = usesItemsKey
        ? {
            ...rawObj,
            ...(Array.isArray(rawObj.packs) ? { packs: existingPacks } : {}),
            items: nextList,
          }
        : {
            ...rawObj,
            schemaVersion: rawObj.schemaVersion ?? 2,
            packs: existingPacks,
            emojis: nextList,
          };

      await atomicWriteFile(manifestPath, JSON.stringify(nextManifest, null, 2) + "\n");
    } catch (err) {
      if (wroteImagePath) {
        await fs.unlink(wroteImagePath).catch(() => {});
      }
      if (!packDirExisted) {
        await fs.rmdir(packDir).catch(() => {});
      }
      throw err;
    }

    invalidateRepoCache(realRepoDir, { keepImageCache: true });
  });

  const repo = await loadRepo(realRepoDir, { forceRefresh: false });
  const importedEntry = repo.index.byId.get(finalId);
  if (!importedEntry) {
    throw new Error(`导入完成但未能从仓库索引中读取新条目：${finalId}`);
  }

  const dataUri = `data:${detected.mime};base64,${buffer.toString("base64")}`;
  return {
    emoji: stripPublic(importedEntry),
    dataUri,
    repo,
    convertedFrom,
  };
}
