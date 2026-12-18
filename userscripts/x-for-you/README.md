# 通过 MCP 读取 X 推荐推文

在 Chrome 的 Automation Script 中安装或更新同目录的 `x-for-you.user.js`。打开已登录的 [X 主页](https://x.com/home)，选中「为你推荐」。将项目的 MCP 服务连接到扩展，在扩展的 MCP 设置中授权该标签页，然后刷新 X 页面。首次配置可参考[项目 MCP 说明](../../mcp/README.md)。

1. 调用 `tabs_list`，找到 X 主页的 `tabId`。
2. 调用 `script_handlers({"tabId":7})`，找到包含 `getForYouTweets` 的条目，取其 `scriptId`。示例中的两个 ID 均需替换为实际值。
3. 将下面的参数传给 `script_call`。

```json
{
  "tabId": 7,
  "scriptId": 13,
  "handler": "getForYouTweets",
  "params": { "limit": 5 },
  "timeoutMs": 25000
}
```

`result.status` 为 `completed` 时，从 `result.value.posts` 读取推文数组。每条包含字符串 ID（`id`）、显示名（`author`）、账号（`handle`）、发布时间（`publishedAt`）、时间线上显示的正文（`text`）和原文链接（`url`），以及头像（`avatar`）、图片或视频封面（`media`，最多 4 张）、转帖说明（`context`）和 X 显示的回复、转帖、喜欢、浏览数（`replies`、`reposts`、`likes`、`views`，无则为空字符串）。失败时从 `result.error` 读取原因。

`limit` 默认为 20，支持 1 至 100 的整数。标签页不在首页「为你推荐」时，脚本会先切换过去（不刷新页面）；`fresh` 为 `true` 时先点「首页」回到顶部加载最新推文。脚本会从当前浏览位置逐屏读取，按推文 ID 去重。MCP 采集最多等待约 20 秒。可读取的条数或单次响应大小受限时，返回已取得的完整推文，`count` 为实际条数，`partial` 为 `true`。

## 按页读取推荐流与评论（2.0）

脚本在 `document-start` 注入页面环境，监听 X 自己发出的 `HomeTimeline`（为你推荐）和 `TweetDetail`（推文详情与评论）请求，直接解析它们的 JSON，不读页面 DOM：

- `xfeedTimeline` `{"fresh":true}` 回到「为你推荐」顶部并返回 X 重新加载的第一页；`{"fresh":false}` 滚到底，返回 X 加载的下一页。结果为 `{posts, hasMore, pages}`。
- `xfeedReplies` `{"id":"推文ID","pages":已取得页数}` 在页面内打开推文（不刷新），向下滚动直到第 `pages+1` 页，返回之后的 `replies`（每条带 `threadId`、`depth`、`replyTo`、`moreInX`）、`focal`、累计 `pages` 和 `hasMore`。页面内导航不生效时会整页打开推文，这次调用随旧页面取消，重试即可。
- 2.1.0 起，`posts`、`replies`、`focal` 里每条的 `media` 是对象数组（最多 4 项）：`{type: photo|video|animated_gif, url（照片或封面，pbs.twimg.com）, width, height, durationMs?, variants?: [{url（video.twimg.com 上的 mp4）, bitrate}]}`。菜单导出和 `getForYouTweets` 仍是图片地址字符串。
- `xfeedReply` `{"id":"被回复的推文ID","text":"评论"}`（2.2.0 起）用 X 自己的回复框发评论：在页面内打开这条推文，点它的回复按钮，粘贴文字并点「回复」，以 X 的 `CreateTweet` 响应确认，返回 `reply`（字段同评论）。X 拒绝时报 `x_reply_rejected`（带 X 的说明），超出字数报 `x_reply_too_long`；点了「回复」却没等到响应报 `x_reply_unconfirmed`，此时不要自动重试，先去 X 查看。发出前失败或被拒绝时会关掉回复框并丢弃草稿。
- `xfeedProbe` 列出最近拦截到的请求，用于核对。

失败时 `error` 以 `x_code: 说明` 开头（如 `x_signed_out`、`x_rate_limited`、`x_not_visible`、`x_format`）。只有页面在登录页时才报 `x_signed_out`；首页还没渲染出来（如刚重新加载）报 `x_loading`，稍后重试即可（2.1.1 起）。

## SparkClaw 与静思手机端

SparkClaw Gateway 内嵌了本脚本的副本（`services/gateway/internal/xfeed/x-for-you.user.js`），通过邮件同一个 Automation Script MCP 服务按版本自动安装或更新，并以 `xfeed.list`、`xfeed.replies`、`xfeed.media` 提供给静思手机端「今日」左侧的 X 推荐页及其评论页；图片和视频由 Gateway 从 X 的 CDN 按需拉取并缓存，手机在应用内查看。修改本脚本后请同步该副本并提高 `@version`。
