# AI 对话导出（RevivalStack 分支）

`ai-chat-export.user.js` 是 SparkClaw 维护的 [RevivalStack AI Chat Exporter](https://github.com/revivalstack/ai-chat-exporter) 分支（`3.1.0-sparkclaw.1`），在 ChatGPT、Claude、Gemini 和 Grok 页面运行。原 MIT 许可见同目录 `LICENSE`。

脚本不在页面上添加任何按钮、大纲或批量控件，只在页面里放一个隐藏的 `<output id="sparkclaw-ai-export-bridge">`。调用方设置它的 `data-command` 后派发 `sparkclaw-ai-export-command` 事件，等 `data-state` 变为 `ready` 或 `failed`：

| 命令 | 结果 |
| --- | --- |
| `timeline.scan` | 在 `textContent` 返回可见历史的会话列表 JSON |
| `conversation.capture` | 在 `textContent` 返回当前会话的原始 JSON（内容连续三次不变才返回） |
| `conversation.export-json` | 以浏览器下载保存当前会话的原始 JSON |

只接受这三个固定命令，不执行调用方提供的代码。

## SparkClaw

SparkClaw 在 `tools/automation-userscripts/` 保存本脚本的固定副本，部署时由 `scripts/install-automation-userscripts.mjs` 通过邮件同一个 Automation Script MCP 服务写入扩展并逐字节核对。Gateway 的 `ai_chat.export` 由 Browser Controller 在自己的任务页里派发 `conversation.export-json` 并接收下载；`scripts/ai-chat/` 的批量导出用 `timeline.scan` 和 `conversation.capture`，导入本目录生成的 `timeline-core.mjs`。修改本脚本后同步该副本及其 `manifest.json` 中的 SHA-256。

## 修改与检查

只改 `src/timeline-batch.js` 或脚本其余部分，然后在项目根目录运行：

```sh
node userscripts/ai-chat-export/build.mjs
node userscripts/ai-chat-export/build.mjs --check
node --test userscripts/ai-chat-export/test/timeline-batch.test.mjs
```

构建把 `src/timeline-batch.js` 嵌入脚本的 `BEGIN/END SPARKCLAW BATCH` 区段，并生成 `timeline-core.mjs`。
