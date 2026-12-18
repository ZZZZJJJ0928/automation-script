# 码上放心追溯码查询（MCP）

脚本：[mashangfangxin-trace.user.js](./mashangfangxin-trace.user.js)。在 Chrome 已打开的 [码上放心](https://www.mashangfangxin.com/) 页面通过 `GM_mcp` 注册 `query`、`captcha` 两个具名入口，AI 传入药品追溯码，返回药品验证结果与追溯信息。

查询使用页面自带的接口客户端，与在网页上手动查询相同：先校验图片验证码，再查询追溯信息，不跳转页面、不需要登录。

## 准备

1. 在本分支扩展中安装脚本（或通过 MCP `scripts_write` 写入）。
2. 在扩展设置中授权码上放心标签页，然后刷新该页面。
3. 可选：在「设置」中勾选「使用浏览器下载 API」并允许下载权限，验证码图片会保存为 PNG，供 AI 直接查看；未开启时验证码以 data URL 返回。

## 调用流程

先用 `tabs_list` 找到码上放心页面的 `tabId`，再用 `script_handlers` 找到 `scriptId`；结果中也列出两个入口的说明和参数格式。网站每次查询都需要图片验证码，因此分两步：

**第 1 步：传入追溯码，取得验证码**

```json
script_call {"tabId":7,"scriptId":13,"handler":"query","params":{"code":"81234567890123456789"}}
```

返回 `status: "captcha_required"`、`imageToken`，以及 `imagePath`（验证码 PNG 的本机路径）或 `image`（data URL）。

**第 2 步：识别验证码，带上 `captcha` 和 `imageToken` 再次调用**

```json
script_call {"tabId":7,"scriptId":13,"handler":"query","timeoutMs":25000,
  "params":{"code":"81234567890123456789","captcha":"6658","imageToken":"…"}}
```

| `status` | 含义 |
| --- | --- |
| `completed` | 查询成功，`ok: true` |
| `captcha_wrong` | 验证码错误，结果中已附带新的验证码和 `imageToken`，识别后重试第 2 步 |
| `no_trace_info` | 查无此码、未上传追溯信息或码已注销，原因在 `message` |

脚本错误（追溯码格式不对、接口失败等）以 `script_call` 结果的 `failed` 和 `error` 返回。

成功结果：

- `summary`：药品名称、药品验证（正常/异常）、有效期状态、扫码人数、生产企业、批准文号、规格、批号、生产日期等，字段与网页结果页一致。
- `drugInfo`：追溯接口原始数据。
- `drugDetail`：药品详情接口原始数据；获取失败时为空，原因在 `detailError`。

其他参数：

- `"handler":"captcha"`：只获取新的验证码，可传 `{"saveImage": false}`。
- `saveImage: false`：不保存验证码 PNG，直接返回 data URL。
- `query` 的 `params` 也可直接传追溯码字符串，等同于 `{"code": "..."}`。

支持 20 位药品追溯码（5、8 或 92–99 开头，可含空格）以及 GS1、SSCC 码。

## 滑块验证

平台风控可能在查询时于页面弹出「向右滑动验证」。脚本不会绕过它：

- 脚本通过绑定到本次调用的 `report` 上报一条 `status: "slider_required"` 记录，可用 `script_results` 按该调用的 `callId` 查看。
- 用户在浏览器中手动完成滑块后，查询自动继续。原调用可能已显示 `timed_out`，用同一 `callId` 查询 `script_results` 获取最终结果。
- 2 分钟内未完成则返回失败，需重新查询。

注意：脚本按网页首次打开结果页的方式查询，可能与网页查询一样计入扫码人数。扫码人数达到 2 时，网页（以及 `summary`）会判定为「异常」，避免对同一个码反复查询。
