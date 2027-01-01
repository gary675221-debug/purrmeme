import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const distDir = path.join(root, "dist");

await fs.mkdir(distDir, { recursive: true });

async function bundleClient(entryFile) {
  const res = await esbuild.build({
    entryPoints: [path.join(root, "src", entryFile)],
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["es2022"],
    minify: true,
    treeShaking: true,
    write: false,
  });
  return res.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");
}

function minifyCss(css) {
  return css
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\s+/g, " ")
    .replace(/\s*([{}:;,>+~])\s*/g, "$1")
    .replace(/;}/g, "}")
    .trim();
}

const BASE_CSS = `
:root { color-scheme: light dark; --ce-danger: #c62828; }
[data-theme="dark"] { --ce-danger: #ff8a80; }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { --ce-danger: #ff8a80; } }
* { box-sizing: border-box; }
html, body {
  margin: 0; padding: 0;
  color: var(--color-text-primary, canvastext);
  font-family: var(--font-sans, system-ui, -apple-system, "Segoe UI", sans-serif);
  font-size: 16px; line-height: 1.5;
}
[hidden] { display: none !important; }
button:focus-visible, input:focus-visible, textarea:focus-visible {
  outline: 2px solid var(--color-ring-primary, highlight);
  outline-offset: 2px;
}
.ce-pill {
  appearance: none;
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.3));
  background: var(--color-background-primary, canvas);
  color: var(--color-text-primary, canvastext);
  font-size: 16px; font-family: inherit; line-height: 1.3;
  padding: 6px 12px; border-radius: 10px;
  cursor: pointer; white-space: nowrap; flex-shrink: 0;
  transition: opacity 0.15s ease, transform 0.12s ease;
}
.ce-pill:hover:not(:disabled) { opacity: 0.88; }
.ce-pill:active:not(:disabled) { transform: scale(0.98); }
.ce-pill:disabled { opacity: 0.5; cursor: not-allowed; }
.ce-pill.active {
  background: var(--color-background-inverse, canvastext);
  color: var(--color-text-inverse, canvas);
  border-color: transparent; font-weight: 600;
}
.ce-input {
  width: 100%; min-width: 0;
  font-size: 16px; font-family: inherit;
  padding: 8px 10px; border-radius: 10px;
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.32));
  background: var(--color-background-primary, canvas);
  color: var(--color-text-primary, canvastext);
}
.ce-media {
  width: 100%; aspect-ratio: 1 / 1;
  border-radius: 10px; overflow: hidden;
  background: transparent;
  display: flex; align-items: center; justify-content: center;
}
.ce-thumb-btn {
  appearance: none; border: 0; padding: 0; margin: 0;
  width: 100%; height: 100%;
  background: transparent; cursor: pointer;
  display: flex; align-items: center; justify-content: center;
}
.ce-thumb-btn:disabled { opacity: 0.5; cursor: not-allowed; }
.ce-thumb {
  width: 100%; height: 100%;
  object-fit: contain; display: block; background: transparent;
}
.ce-placeholder, .ce-oversized {
  font-size: 16px; color: var(--color-text-secondary, graytext);
  text-align: center; padding: 8px;
}
.ce-retry-btn {
  appearance: none;
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.32));
  background: var(--color-background-primary, canvas);
  color: var(--color-text-primary, canvastext);
  font-size: 16px; font-family: inherit;
  padding: 6px 10px; border-radius: 8px; cursor: pointer;
}
.packs-row {
  display: flex; flex-wrap: nowrap; gap: 6px;
  overflow-x: auto; padding-bottom: 2px;
  scrollbar-width: thin;
}
.empty-state {
  padding: 24px 12px; text-align: center;
  font-size: 16px; color: var(--color-text-secondary, graytext);
}
.status-line {
  font-size: 16px; color: var(--color-text-secondary, graytext);
  min-height: 24px;
}
.is-error { color: var(--color-text-danger, var(--ce-danger)) !important; }
`;

const INLINE_CSS = `
html, body { background: transparent; }
.inline-wrap { display: flex; flex-direction: column; align-items: flex-start; gap: 10px; padding: 4px 2px; }
.loading { font-size: 16px; padding: 8px 4px; color: var(--color-text-secondary, graytext); }
.error-box { font-size: 16px; padding: 8px 4px; color: var(--color-text-danger, var(--ce-danger)); }
.sticker-box {
  display: inline-flex; align-items: center; justify-content: center;
  border-radius: 16px; overflow: hidden; background: transparent;
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.18));
  box-shadow: 0 2px 10px rgba(0,0,0,0.08); padding: 4px;
}
.sticker-img { display: block; width: 200px; height: 200px; object-fit: contain; background: transparent; border-radius: 12px; }
.action-row, .quick-replies, .drawer-tabs { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.drawer {
  width: 100%; max-width: 460px;
  border-radius: 14px;
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.24));
  background: var(--color-background-secondary, canvas);
  padding: 12px; display: flex; flex-direction: column; gap: 10px;
}
.mini-grid {
  display: grid; grid-template-columns: repeat(auto-fill, minmax(112px, 1fr));
  gap: 10px; max-height: 320px; overflow-y: auto; padding-right: 2px;
}
.mini-card {
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.22));
  background: var(--color-background-primary, canvas);
  border-radius: 12px; padding: 8px;
  display: flex; flex-direction: column; align-items: center; gap: 6px;
  content-visibility: auto; contain-intrinsic-size: 120px 168px;
}
.mini-caption {
  width: 100%; font-size: 16px; line-height: 1.3; text-align: center;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
`;

const PANEL_CSS = `
html, body, #root { height: 100%; background: var(--color-background-primary, canvas); }
.panel-shell { height: 100%; display: flex; flex-direction: column; overflow: hidden; }
.panel-header {
  flex-shrink: 0; padding: 12px 14px 10px;
  border-bottom: 1px solid var(--color-border-primary, rgba(128,128,128,0.22));
  background: var(--color-background-primary, canvas);
  display: flex; flex-direction: column; gap: 10px;
}
.title-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.panel-title { margin: 0; font-size: 20px; font-weight: 700; line-height: 1.3; }
.header-actions, .tabs-row, .freq-row { display: flex; flex-wrap: wrap; gap: 8px; }
.settings-drawer {
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.24));
  background: var(--color-background-secondary, canvas);
  border-radius: 12px; padding: 10px;
  display: flex; flex-direction: column; gap: 8px;
}
.field-label, .scan-report { font-size: 16px; color: var(--color-text-secondary, graytext); }
.repo-row { display: flex; gap: 8px; align-items: center; }
.repo-row .ce-input { flex: 1; }
.freq-section { display: flex; flex-direction: column; gap: 6px; }
.grid-scroll { flex: 1; overflow-y: auto; padding: 12px 14px; }
.emoji-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(144px, 1fr)); gap: 12px; }
.emoji-card {
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.22));
  background: var(--color-background-secondary, canvas);
  border-radius: 14px; padding: 10px;
  display: flex; flex-direction: column; gap: 8px;
  content-visibility: auto; contain-intrinsic-size: 150px 220px;
}
.emoji-footer { display: flex; flex-direction: column; gap: 6px; }
.emoji-caption {
  font-size: 16px; font-weight: 500; line-height: 1.35;
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.card-actions { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
.card-btn {
  appearance: none;
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.28));
  background: var(--color-background-primary, canvas);
  color: var(--color-text-primary, canvastext);
  font-size: 16px; font-family: inherit;
  padding: 4px 10px; border-radius: 8px; cursor: pointer;
}
.fav-btn.active { border-color: transparent; font-weight: 700; }
.panel-footer {
  flex-shrink: 0; padding: 10px 14px 12px;
  border-top: 1px solid var(--color-border-primary, rgba(128,128,128,0.22));
  background: var(--color-background-primary, canvas);
  display: flex; flex-direction: column; gap: 6px;
}
.edit-modal { position: fixed; inset: 0; z-index: 50; display: flex; align-items: center; justify-content: center; padding: 16px; }
.edit-backdrop { position: absolute; inset: 0; background: rgba(0,0,0,0.48); }
.edit-dialog {
  position: relative; width: 100%; max-width: 440px;
  border-radius: 16px;
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.3));
  background: var(--color-background-primary, canvas);
  padding: 16px; display: flex; flex-direction: column; gap: 12px;
}
.edit-title { font-size: 18px; font-weight: 700; }
.edit-field { display: flex; flex-direction: column; gap: 6px; }
.edit-textarea { resize: vertical; }
.edit-status { font-size: 16px; color: var(--color-text-secondary, graytext); }
.edit-actions { display: flex; justify-content: flex-end; gap: 8px; }
.import-dialog { max-height: 92vh; overflow-y: auto; }
.import-preview-row {
  display: flex; align-items: center; gap: 12px;
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.24));
  background: var(--color-background-secondary, canvas);
  border-radius: 12px; padding: 10px;
}
.import-thumb {
  width: 72px; height: 72px; flex-shrink: 0;
  border-radius: 10px; object-fit: contain;
  background: var(--color-background-primary, canvas);
}
.import-meta {
  font-size: 16px; line-height: 1.4;
  color: var(--color-text-secondary, graytext);
  word-break: break-word;
}
.import-drop {
  display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
}
.import-new-pack {
  display: flex; flex-direction: column; gap: 8px;
  padding: 10px; border-radius: 10px;
  border: 1px solid var(--color-border-primary, rgba(128,128,128,0.22));
  background: var(--color-background-secondary, canvas);
}
select.ce-input { font-size: 16px; }
`;

function wrapHtml(pageCss, js) {
  return `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none';" /><title>PurrMeme</title><style>${minifyCss(BASE_CSS + pageCss)}</style></head><body><div id="root"></div><script type="module">${js}</script></body></html>`;
}

async function bundleServer() {
  const outFile = path.join(distDir, "server.mjs");
  await esbuild.build({
    entryPoints: [path.join(root, "src", "server.mjs")],
    outfile: outFile,
    bundle: true,
    format: "esm",
    platform: "node",
    target: ["node18"],
    minify: false,
    treeShaking: true,
    banner: {
      js: 'import { createRequire as __purrmemeCreateRequire } from "node:module"; const require = __purrmemeCreateRequire(import.meta.url);',
    },
  });
  const stat = await fs.stat(outFile);
  return stat.size;
}

const [inlineJs, panelJs, serverBytes] = await Promise.all([
  bundleClient("inline-client.mjs"),
  bundleClient("panel-client.mjs"),
  bundleServer(),
]);

const inlineHtml = wrapHtml(INLINE_CSS, inlineJs);
const panelHtml = wrapHtml(PANEL_CSS, panelJs);

await Promise.all([
  fs.writeFile(path.join(distDir, "inline.html"), inlineHtml, "utf8"),
  fs.writeFile(path.join(distDir, "panel.html"), panelHtml, "utf8"),
]);

console.log(
  `Built PurrMeme: inline.html (${Buffer.byteLength(inlineHtml)} B), panel.html (${Buffer.byteLength(panelHtml)} B), server.mjs (${serverBytes} B, standalone bundle)`
);
