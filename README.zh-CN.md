# PurrMeme (`cat-emoji`)

[English](./README.md) | **简体中文**

面向 **Antigravity 桌面端**的跨平台本地多套系表情包与双向斗图插件（支持 **Windows / macOS / Linux**）。

> **🎨 配套官方图库**：本插件仓库为纯代码（MIT 协议），不包含表情包图片资产，支持挂载任意本地图片目录。推荐直接搭配官方轻量化图库 👉 **[purrmeme-packs](https://github.com/gary675221-debug/purrmeme-packs)**（6 套系 145 张 320–400px WebP，开箱即用）。

---

## 核心特性

- **零读图省 Token**：AI 仅根据隐藏情绪标签与语义同义词直接单步调用 `send_emoji`，绝不读取本地图片像素。
- **双向斗图面板**：对话中输入 `/emoji` 呼出右侧边栏 **PurrMeme** 面板，支持点图直发、一键快捷回敬、收藏夹、搜索、套系切换与最近使用防重复。
- **四档发图频率**：随时在面板切换 **每轮都发 / 活跃 / 看气氛 / 仅斗图**，并自动同步至插件内置 `rules/AGENTS.md` 动态区。
- **开箱即用导图**：在面板点 **+ 导入** 选本地图片，浏览器侧 Canvas 自动压缩为 `<= 400px` WebP 并写入 `manifest.json`（无需安装 Python 或 ffmpeg）。
- **跨平台单文件零依赖部署**：构建产物 `dist/server.mjs` 已将全部运行依赖打为单文件，安装器不依赖目标目录 `node_modules`。
- **非桌面端静默隔离**：在纯终端 `agy` CLI、IDE 或 ACP 等不支持 MCP App 卡片的环境中自动隐藏工具并静默隔离，不干扰纯文本会话。

---

## 3 步快速安装

> **前置环境**：**Antigravity 桌面端** + **Node.js >= 18.18**（终端运行 `node -v` 确认）。
> 正常发图、开面板、浏览器选图导入均**不需要** Python 或 ffmpeg。

### 方式一：下载预构建 Release 包（免 `npm install`，最快）

1. 下载并解压 [Releases](https://github.com/gary675221-debug/purrmeme/releases) 中最新版本的 `purrmeme-v*.zip`。
2. 克隆官方图库（或准备任意本地图片文件夹）：
   - **macOS / Linux**：`git clone https://github.com/gary675221-debug/purrmeme-packs.git ~/emoji`
   - **Windows PowerShell**：`git clone https://github.com/gary675221-debug/purrmeme-packs.git "$HOME\emoji"`
3. 进入解压后的目录执行一键安装：
   - **macOS / Linux**：`node scripts/install.mjs --repo ~/emoji`
   - **Windows PowerShell**：`node scripts/install.mjs --repo "$HOME\emoji"`

### 方式二：从源码构建安装

#### macOS / Linux

```bash
# 1. 下载配套图库与插件源码
git clone https://github.com/gary675221-debug/purrmeme-packs.git ~/emoji
git clone https://github.com/gary675221-debug/purrmeme.git ~/purrmeme

# 2. 构建单文件产物并安装到 Antigravity 插件目录
cd ~/purrmeme
npm install
npm run build
node scripts/install.mjs --repo ~/emoji
```

#### Windows 11 (PowerShell)

```powershell
# 1. 下载配套图库与插件源码
git clone https://github.com/gary675221-debug/purrmeme-packs.git "$HOME\emoji"
git clone https://github.com/gary675221-debug/purrmeme.git "$HOME\purrmeme"

# 2. 构建单文件产物并安装到 Antigravity 插件目录（注意路径不要带末尾反斜杠）
cd "$HOME\purrmeme"
npm install
npm run build
node scripts/install.mjs --repo "$HOME\emoji"
```

> 安装脚本会自动把运行时文件部署到：
> - macOS / Linux：`~/.gemini/config/plugins/cat-emoji`
> - Windows：`%USERPROFILE%\.gemini\config\plugins\cat-emoji`
>
> 并自动将 `mcp_config.json` 中的 `--default-repo` 指向你的图库路径。`${PLUGIN_ROOT}` 与 `${PLUGIN_DATA}` 变量由 Antigravity 宿主自动注入，无需手动修改。

### 第 3 步：重启 Antigravity 桌面端并验收

1. **完全退出并重新启动** Antigravity 桌面端。
2. 打开任意对话，输入 `/emoji` —— 右侧弹出 **PurrMeme** 面板并显示表情包网格即安装成功。
3. 点击任意表情包直接发送斗图，或对 AI 说「给我发一张贴贴表情包」。
4. 如觉得默认「每轮都发」频率偏高，可在面板顶部一键切换为 **活跃 / 看气氛 / 仅斗图**。

---

## 自建空图库（不使用官方图库）

不想下载现成套系也可以！新建任意空文件夹（如 `~/my-emojis` 或 `D:\my-emojis`），把 `.webp` / `.png` / `.jpg` / `.gif` 图片（单图 `<= 720 KiB`）直接放进去，甚至**不需要手写 `manifest.json`**。打开 PurrMeme 面板右上角 **设置**，填好该文件夹的绝对路径并保存即可自动扫描使用。

---

## 常用维护命令

```bash
# 预览安装变更（不落盘）
node scripts/install.mjs --dry-run --repo ~/emoji

# 校验已安装插件完整性（兼容运行时自动同步的动态规则区）
node scripts/install.mjs --check

# 安全卸载（保留你手工改过静态规则的文件）
node scripts/install.mjs --uninstall

# 运行单元测试（跨平台）
npm test
```

> 关于 `--target rules`：常规 Antigravity 插件安装**只需默认的 `--target plugin`**，插件会自动加载内置 `rules/AGENTS.md`。`--target rules` 仅用于不支持插件级规则目录的特殊环境作为备选。

---

## 30 秒排错 FAQ

- **点左侧全局图标打开 PurrMeme，点图却没有发出而是提示“已复制”？**
  这是正常设计：左侧全局入口用于图库管理与预览；请在具体对话窗口中输入 `/emoji` 打开**右侧对话面板**，点图即可一键发送。
- **以后想更换图库目录需要重新安装吗？**
  不需要！点面板右上角 **设置** → 输入新的本地文件夹绝对路径（支持 `~/`）→ 点 **保存** 即可热切换。也支持通过环境变量 `CAT_EMOJI_REPO` 指定默认目录。
- **通过 `import_emoji` 工具传入本地超大图片路径时提示缺少编码器？**
  面板内点「选择本地图片…」走浏览器 Canvas 压缩，**无需任何外部工具**；仅当通过纯文件路径导入 `> 720 KiB` 非 WebP 大图时，服务端需要本机装有 Python Pillow（`pip install pillow`）或带 `libwebp` 的 `ffmpeg`。
- **在终端 `agy` CLI 下看不到表情包工具？**
  正常现象，插件检测到非桌面环境后会自动静默隔离。如果桌面端被误判，可设置环境变量 `CAT_EMOJI_HOST=desktop`。
- **怎么升级到最新版本？**
  在源码目录执行 `git pull && npm install && npm run build && node scripts/install.mjs --repo <你的图库路径>`，旧配置会自动备份到同级 `.cat-emoji-backups/` 目录中。

---

## 开源协议

本插件仓库全部代码基于 [MIT License](./LICENSE) 开源。配套图库各套系的图片版权与署名详见 [purrmeme-packs](https://github.com/gary675221-debug/purrmeme-packs)。
