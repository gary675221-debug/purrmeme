---
name: manage-emoji-repo
description: 管理 PurrMeme（cat-emoji）本地多套系表情包仓库：新增套系或图片、批量补录 caption/mood/tags、处理超限大图与重复图片，以及接入外部 JSON 清单图库。
---

# 管理猫猫表情包仓库

PurrMeme（插件 ID：`cat-emoji`）支持递归扫描仓库根目录及 `packs/*` 子目录（最多 3 层，自动跳过 `.git`、`node_modules` 及 `.*` 隐藏目录），并兼容 Schema v2、Schema v1 以及外部 `items`/`keywords` 风格清单。

## 1. 新增套系或图片

1. **一键导入（推荐）**：直接点击侧边栏 `PurrMeme` 面板顶部 **+ 导入** 按钮（选择本地图片时在浏览器侧自动缩放为 `<= 400px` WebP 并写入 `manifest.json`，无需安装 Python/ffmpeg），或调用 MCP 工具 `import_emoji` 传入本机图片路径入库（超限大图自动转码需本机具备 Python Pillow 或 ffmpeg）。
2. 支持格式：`.jpg`、`.jpeg`、`.png`、`.webp`、`.gif`。
3. **单图体积限制**：必须 `<= 720 KiB`（737,280 字节），确保 Base64 Data URI 严格小于 1 MiB。超限图片需先压缩再入库。
4. 推荐目录结构：
   ```text
   <repoDir>/
     manifest.json
     packs/
       starry-catgirl/
         shock.webp
       my-new-pack/
         happy.webp
   ```
   （根目录直接放置的图片归入默认套系；若多套系存在同名 ID，服务会自动按 `<pack>-<id>` 命名空间去重。）
5. 放好图片后，在侧边栏 `PurrMeme` 面板点击**刷新**，或让服务重新扫描。未入库图片会自动出现，默认标记为 `待补充情绪标签`（`unindexed: true`）。

## 2. 补录 `caption` / `mood` / `tags`

- **少量修改**：直接在侧边栏 `PurrMeme` 面板点击卡片进入编辑，保存后会自动原子写入 `manifest.json`（Schema v2）并同步更新 `rules/AGENTS.md` 动态区块。
- **批量补录**：按 Schema v2 格式编辑 `<repoDir>/manifest.json`（切勿使用 `read_file` 读取大批图片，仅根据文件名或用户提供的文字描述补录）：
  ```json
  {
    "schemaVersion": 2,
    "packs": [
      { "id": "starry-catgirl", "name": "星空猫娘", "description": "日常 Q 版表情包" }
    ],
    "emojis": [
      {
        "id": "shock",
        "pack": "starry-catgirl",
        "file": "packs/starry-catgirl/shock.webp",
        "caption": "猫猫震惊!",
        "mood": "极度震惊、吃瓜惊呆、剧情反转",
        "tags": ["震惊", "吃瓜", "惊呆", "反转"]
      }
    ]
  }
  ```
- 保存后在侧边栏 `PurrMeme` 面板点击刷新，或调用 `list_emojis` / `search_emoji` 验证。若报告 `duplicateHashes`，说明仓库中存在内容完全相同的图片，可按需清理副本。

## 3. 接入外部图库

1. **直接切换仓库路径**：在侧边栏 `PurrMeme` 面板的**设置**中输入任意本地图库根目录的绝对路径（或 `~/` 路径，必须真实存在且可读）。`settings.repoDir` 会持久化保存，优先级高于默认路径。
2. **外部清单字段自动兼容映射**（无需手动改键名）：
   - 文件路径 ← `file || path || filename`
   - `caption` ← `caption || text || 文件名`
   - `mood` ← `mood || emotion || description`
   - `tags` ← `tags || keywords || []`
   - `pack` ← `pack || 所在子目录名 || "default"`
3. 若图库超过 30 张图片，`rules/AGENTS.md` 动态段会自动切换为「常用 15 张摘要 + 引导直接单步调用 `send_emoji({ query, pack?, tag? })`」，避免规则膨胀与多余往返。
4. 如需合并多套图库，建议将图片按套系复制到 `<repoDir>/packs/<pack-name>/`，确认单图均 `<= 720 KiB`；随后刷新目录并检查 `scanReport.duplicateHashes`。
