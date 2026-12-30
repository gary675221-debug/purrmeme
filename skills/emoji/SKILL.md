---
name: emoji
description: 快捷打开右侧「PurrMeme」猫猫表情包斗图面板（支持 /emoji 一键弹出；如果附带关键词则直接发送一张应景表情包）。
---

# `/emoji` 快捷指令

当用户触发 `/emoji` 时：
- **无额外参数（或要求打开面板/选图）**：立刻直接调用 `call_mcp_tool(ServerName="cat-emoji_emoji", ToolName="open_emoji_panel", Arguments={})` 打开右侧边栏「PurrMeme」面板，并用一句简短暖心的话提示已打开。
- **附带情绪/关键词参数（如 `/emoji 贴贴`、`/emoji 摸鱼`）**：直接调用 `call_mcp_tool(ServerName="cat-emoji_emoji", ToolName="send_emoji", Arguments={"query": "<关键词>"})` 发送对应猫猫表情包，并在下方附一句简短互动话。
