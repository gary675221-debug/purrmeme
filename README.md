# PurrMeme (`cat-emoji`)

**English** | [简体中文](./README.zh-CN.md)

A cross-platform local multi-pack sticker & emoji-battle plugin for **Antigravity Desktop** (supports **Windows / macOS / Linux**).

> **🎨 Official Companion Sticker Packs**: This repository contains plugin code only (MIT License) and ships no sticker images. It mounts any local sticker folder—get started right away with the official lightweight repository 👉 **[purrmeme-packs](https://github.com/gary675221-debug/purrmeme-packs)** (6 packs / 145 WebP stickers at 320–400px).

---

## Highlights

- **Zero-Vision Token Savings**: The AI selects and sends stickers in a single step (`send_emoji`) using hidden mood metadata and semantic synonyms—never reading raw image pixels into context.
- **Two-Way Sticker Battles**: Type `/emoji` in any chat to open the **PurrMeme** side panel for one-click sending, quick replies, favorites, instant search, pack filtering, and recency-based anti-repetition.
- **Four Frequency Modes**: Switch between **Always / Active / Mood / Battle Only** directly in the panel; changes sync automatically to the dynamic section of `rules/AGENTS.md`.
- **Zero-Setup Image Import**: Click **+ Import** in the panel to pick local images—browser-side Canvas automatically resizes and converts them to `<= 400px` WebP and updates `manifest.json` (no Python or ffmpeg required).
- **Standalone Zero-Dependency Bundle**: `dist/server.mjs` bundles all runtime dependencies into a single file so installed plugin folders need no `node_modules`.
- **Automatic Non-Desktop Isolation**: Quietly disables itself in terminal `agy` CLI, IDE, or ACP environments where MCP App UI cards are unavailable.

---

## Quick Start (3 Steps)

> **Requirements**: **Antigravity Desktop** + **Node.js >= 18.18** (`node -v`).
> Neither Python nor ffmpeg is needed for sending stickers, using the panel, or importing images from the panel UI.

### Option A: Prebuilt Release Archive (Fastest, no `npm install`)

1. Download and extract the latest `purrmeme-v*.zip` from [Releases](https://github.com/gary675221-debug/purrmeme/releases).
2. Clone the official sticker packs (or prepare any local image folder):
   - **macOS / Linux**: `git clone https://github.com/gary675221-debug/purrmeme-packs.git ~/emoji`
   - **Windows PowerShell**: `git clone https://github.com/gary675221-debug/purrmeme-packs.git "$HOME\emoji"`
3. Run the installer inside the extracted folder:
   - **macOS / Linux**: `node scripts/install.mjs --repo ~/emoji`
   - **Windows PowerShell**: `node scripts/install.mjs --repo "$HOME\emoji"`

### Option B: Build & Install from Source

#### macOS / Linux

```bash
# 1. Clone the companion sticker packs and plugin source
git clone https://github.com/gary675221-debug/purrmeme-packs.git ~/emoji
git clone https://github.com/gary675221-debug/purrmeme.git ~/purrmeme

# 2. Build the standalone bundle and install into Antigravity
cd ~/purrmeme
npm install
npm run build
node scripts/install.mjs --repo ~/emoji
```

#### Windows 11 (PowerShell)

```powershell
# 1. Clone the companion sticker packs and plugin source
git clone https://github.com/gary675221-debug/purrmeme-packs.git "$HOME\emoji"
git clone https://github.com/gary675221-debug/purrmeme.git "$HOME\purrmeme"

# 2. Build the standalone bundle and install into Antigravity (omit any trailing backslash)
cd "$HOME\purrmeme"
npm install
npm run build
node scripts/install.mjs --repo "$HOME\emoji"
```

> The installer deploys runtime files to:
> - **macOS / Linux**: `~/.gemini/config/plugins/cat-emoji`
> - **Windows**: `%USERPROFILE%\.gemini\config\plugins\cat-emoji`
>
> It also updates `--default-repo` in `mcp_config.json` to your sticker folder. `${PLUGIN_ROOT}` and `${PLUGIN_DATA}` are injected automatically by Antigravity and should be left untouched.

### Step 3: Restart Antigravity Desktop & Verify

1. **Fully quit and relaunch** Antigravity Desktop so the plugin and MCP server reload.
2. Type `/emoji` in any conversation—the **PurrMeme** panel opens on the right with your sticker grid.
3. Click any sticker to send it, or ask the assistant to send a sticker.
4. Use the frequency pills at the top of the panel to switch away from `Always` if you prefer less frequent stickers.

---

## Using Your Own Folder (Without Official Packs)

Create any local folder (e.g. `~/my-emojis` or `D:\my-emojis`), drop in `.webp` / `.png` / `.jpg` / `.gif` files (`<= 720 KiB` each), and open **Settings** in the PurrMeme panel to paste its absolute path. **No `manifest.json` is required**—PurrMeme scans and indexes images automatically.

---

## Maintenance Commands

```bash
# Preview installation changes without writing to disk
node scripts/install.mjs --dry-run --repo ~/emoji

# Verify installed files (tolerates runtime updates to the dynamic rules block)
node scripts/install.mjs --check

# Safely uninstall (preserves any files whose static content you edited)
node scripts/install.mjs --uninstall

# Run cross-platform unit tests
npm test
```

> **Note on `--target rules`**: Standard Antigravity Desktop installations only need the default `--target plugin` mode (the plugin mounts `rules/AGENTS.md` automatically). `--target rules` is only an optional fallback for hosts that do not auto-load plugin-level `rules/`.

---

## Troubleshooting FAQ

- **Clicking a sticker in the left global sidebar copies `[表情: ...]` instead of sending?**
  That is expected: the left global view is for browsing and managing your library. Type `/emoji` inside a chat to open the **right-hand conversation panel** for direct one-click sending.
- **How do I switch sticker folders later?**
  No reinstall needed—open **Settings** in the PurrMeme panel, paste the new absolute path (or `~/...`), and click **Save**. You can also set the `CAT_EMOJI_REPO` environment variable.
- **`import_emoji` complains about a missing encoder for large local file paths?**
  Using the **Choose Local Image…** button inside the panel compresses images via browser Canvas with **no external tools**. Python Pillow (`pip install pillow`) or `ffmpeg` (with `libwebp`) is only needed when passing raw local file paths larger than `720 KiB` via the `import_emoji` tool.
- **Tools do not appear in terminal `agy` CLI?**
  By design, PurrMeme isolates itself outside Desktop hosts. If a Desktop host is ever misdetected, set `CAT_EMOJI_HOST=desktop`.
- **How do I upgrade?**
  Run `git pull && npm install && npm run build && node scripts/install.mjs --repo <your-packs-dir>`. Previous configs are backed up automatically under the sibling `.cat-emoji-backups/` directory.

---

## License

All plugin source code in this repository is licensed under the [MIT License](./LICENSE). See [purrmeme-packs](https://github.com/gary675221-debug/purrmeme-packs) for per-pack sticker licenses and attributions.
