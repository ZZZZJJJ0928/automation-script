# 淘宝和京东商品搜索

`searchTaobao` 和 `searchJd` 通过 Automation Script 在当前 Chrome 中搜索商品。提供名称、品牌、型号、规格或关键词中的任一项即可。工具返回平台排序的搜索结果，默认 5 件，最多 20 件。

## 打开搜索控制台

在项目根目录运行 `node userscripts/product-search/console/server.mjs`，然后打开[本机搜索控制台](http://127.0.0.1:5688/)。选择平台、填写商品信息后点击「搜索商品」。每个平台独立显示结果，可以切换到「原始 JSON」查看或复制完整的 MCP 返回。刷新页面可以回看本浏览器的上次查询。

## 在 MCP 客户端接入

在支持 stdio 的 MCP 客户端中添加以下服务。示例路径对应本机项目，在其他机器上替换为实际绝对路径。Node.js 需要 24 或以上版本。

```json
{
  "mcpServers": {
    "product-search": {
      "command": "node",
      "args": ["/Users/dev/Desktop/automation-script/userscripts/product-search/server.mjs"]
    }
  }
}
```

客户端调用 `tools/list` 后即可看到两个同名工具。下例分别是两次 `tools/call` 的参数。

```json
{"name":"searchTaobao","arguments":{"name":"无线鼠标"}}
```

```json
{"name":"searchJd","arguments":{"name":"无线鼠标","brand":"罗技","model":"G304","limit":3}}
```

| 参数 | 含义 |
| --- | --- |
| `name`、`brand`、`model`、`specification`、`keywords` | 文本，每项最多 200 字符。按此顺序拼成搜索词，平台决定匹配与排序。 |
| `limit` | 返回件数上限，1 至 20 的整数，默认 5。 |

## 读取结果

从 `structuredContent` 读取结果。仅支持文本的客户端可以解析 `content[0].text` 中的同一份 JSON。结果包含 `platform`、`query`、`searchUrl`、`observedAt`、`status` 和 `items`。

每件商品包含 ID、标题、详情页链接、图片，以及平台在搜索结果上展示的品牌、店铺、销量、发货地或规格要点。缺少的字段为 `null` 或空数组。价格为查询时的人民币展示价，`price` 是明确的单一金额，`priceText` 保留区间等价格原文，`priceLabel` 保留新人价、补贴后等条件。

| 业务状态 | 含义 |
| --- | --- |
| `ok` | 搜到商品，可读取 `items`。 |
| `no_results` | 站点明确显示无匹配商品。 |
| `login_required`、`verification_required` | 站点要求登录或验证，可打开 `searchUrl` 完成后重新调用。 |
| `search_unavailable` | 页面跳转、超时或内容无法识别，可打开 `searchUrl` 核对。 |

淘宝优先使用站内 MTop 搜索请求。京东优先读取当前查询的站内预加载网络响应。当接口没有可用数据时，工具读取本次查询的搜索结果卡。`source` 标明数据来自网络响应（`network`）或页面（`page`）。

## 安装或更新浏览器脚本

当前 Chrome 已安装两个脚本。重新安装时，从项目根目录运行下列命令，安装程序会生成独立的 `.user.js` 文件，通过当前已连接的 Automation Script 安装并刷新已授权的标签页。

```sh
node userscripts/product-search/install.mjs
```

浏览器与本机 Automation Script HTTP 服务需要保持连接。安装工具和 stdio 服务默认从本项目的 `tmp/mcp-service/state.json` 读取连接信息。其他本机实例可以通过 `AUTOMATION_SCRIPT_MCP_URL` 和 `AUTOMATION_SCRIPT_MCP_TOKEN` 指定。首次运行时须在扩展中批准连接并授权目标标签页。HTTP 服务的启动参数见[项目 MCP 说明](../../mcp/README.md)。

当前扩展与服务的脚本注册格式不同，工具会自动启用兼容模式。保留两个已授权首页和网址末尾的 `#product-search-mcp` 标记。每次调用会刷新对应首页，临时加载本次查询的脚本，按需打开后台搜索页，通过回环地址把结果交还 MCP，然后清理临时脚本和搜索页。两端支持相同的具名入口时，工具会直接使用 `script_call`。

## 本地验证

```sh
node --test userscripts/product-search/search.test.mjs
npm test --prefix mcp
```
