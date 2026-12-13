<p align="center"><img src="page/icon.png" width="96" alt="Gemini MCP Bridge"></p>

# Gemini MCP Bridge (`gemini-mcp-bridge`)

用你自己的 Google Gemini 网页端（`gemini.google.com/devmode`），通过 **沙箱化 MCP（`read_inbox` / `write_outbox`）+ Chromium CDP** 桥接到 [Magpie](https://github.com/yetone/magpie) 与 OpenAI / Anthropic 客户端，无需逆向 Google 私有接口，自带本地网关与控制台。

Gemini 网页版和 Google Antigravity 的额度是分开算的。这个 MCP 插件让 Magpie 调用 Gemini 网页版，用的是网页端额度，不占 Antigravity 的额度。

**magpie 喜鹊插件名称：keywords：`gemini-mcp-bridge`**

> 非官方插件，与 Google 无关，属于浏览器网页桥接方案，账号风险自负。

## 与 `@magpie-community/opencode-gemini-web-auth`（`gemini-web`）的区别

- **登录方式**：复用本机真实 Chrome 标签页（Chromium CDP，默认端口 `29229`），不提取或重放 Google 网页 Cookie（`__Secure-1PSID` 等），也不读取 Magpie 的登录库。
- **调用端点与对话历史**：直接在真实浏览器页面（`gemini.google.com/app` / `/devmode`）中后台无感输入与捕获回复，而非调用私有 `StreamGenerate` HTTP 接口；对话会保存在你的 Gemini 网页历史中，使用网页端额度。
- **额外能力**：内置本地网关与原生 Magpie 控制台（`127.0.0.1:14328`，供 Cherry Studio / Claude Code / Cursor 等外部客户端复用 OpenAI & Anthropic 接口）、流式工具调用桥接，以及可选的沙箱化 MCP 隧道模式。

> **MCP 模式数据流向说明**：MCP 隧道默认关闭。当你主动开启 MCP 模式时，完整提示词会写入本地沙箱收件箱，由 Google 服务器通过公网 HTTPS 地址（`trycloudflare.com` Quick Tunnel 或你配置的自定义域名，仅由 URL 路径中的随机密钥保护）拉取。

## 工作原理

1. **沙箱化 MCP 服务（`127.0.0.1:14329`）**：仅暴露两个受限工具 `read_inbox` 与 `write_outbox`（无 Shell、无全盘读写），支持通过 Cloudflare Quick Tunnel 或自定义域名映射为 HTTPS MCP 端点。
2. **Chromium CDP 驱动**：复用本机 Chrome CDP（或独立持久化配置目录）。仅在启用自动确认且收发工具卡片显示本次任务标识时点「允许一次」；普通网页对话不自动确认。未连 MCP 时使用页面 DOM 捕获。
3. **Magpie 插件 + 本地网关（`127.0.0.1:14328`）**：提供 OpenAI（`/v1/chat/completions`、`/v1/responses`）和 Anthropic（`/v1/messages`）接口、SSE 心跳保活、工具调用桥接，以及 Magpie 侧边栏控制台。

## 安装与使用

```bash
magpie plugin add gemini-mcp-bridge@1.1.0
magpie plugin login gemini-mcp-bridge
```

1. **登录插件**：在 Magpie 中登录 `Gemini MCP Bridge`，输入 `local`（或远程网关地址）。
2. **登录 Gemini 网页端**：在 Magpie 侧边栏打开 **Gemini MCP Bridge** 控制台，点击 **打开 Gemini DevMode**，在弹出的 Chrome 窗口登录你的 Google 账号。
3. **连接 MCP（推荐，支持超长上下文）**：在控制台点击 **启动隧道** → 复制 MCP 端点 → 粘贴到 `gemini.google.com/devmode` 的 MCP 设置中即可。
4. **给其他客户端用（可选）**：
   - OpenAI 接口：`http://127.0.0.1:14328/v1`
   - Anthropic 接口：`http://127.0.0.1:14328`
   - API Key：填控制台里的 `gwb_...` 密钥

## 在 Antigravity 中使用 Gemini 网页版

在 Magpie 的 **Agent → Antigravity** 选择 `gemini-mcp-bridge/gemini-web-auto`，保持 Magpie 和已登录的 Chrome 运行，重启 Antigravity。这是改用网页模型，不是转移或增加 Antigravity 原生额度。

默认 Agent 的工具说明过长时，网页可能截断请求。把 [web-editor 示例](https://github.com/DaBinBinah/gemini-mcp-bridge/blob/v1.1.0/examples/web-editor/agent.md) 放在项目的 `.agents/agents/web-editor/agent.md`，在 Antigravity 中选择 `web-editor`。该示例只开放查看和修改文件，关闭命令执行；项目内容可能发送至 Google。建议先在样例项目中试用。

## Gemini 指挥 Dot（实验性命令行功能）

这是通过 Magpie 网关启动的独立 Codex 会话，不是 Magpie 聊天页的开关。云端验证环境：Linux、Node 24、Codex CLI 0.166.0、真实 Gemini 网页及模拟 Dot。未验证真实 Astra 账号或其他 Codex 版本。

1. 按上方步骤安装并登录 Gemini，开启工具桥接。另装 `magpie plugin add chatgpt-dot-bridge`，用 Magpie 登录 `codex-aeon`。分别测试两个模型可用后保持 Magpie 运行。
2. 安装 Codex CLI 和 Node.js 22 或更新版，在项目目录执行下列命令。默认连接 `127.0.0.1:3425`，自定义端口加 `--port 端口号`。仅支持本机无需额外密钥的 Magpie 网关。

```bash
npx --package=gemini-mcp-bridge@1.1.0 gemini-dot --file src/calc.js '检查边界条件' '设计两个单元测试'
npx --package=gemini-mcp-bridge@1.1.0 gemini-dot --edit src/calc.js '将 double 函数修正为返回输入的两倍'
```

每次传 1～2 个独立任务。父模型为 `gemini-mcp-bridge/gemini-web-auto`，由它向 `dot-review`（`codex-aeon/gpt-6.3-astra`）派单。每轮使用新的后台 Gemini 对话，关闭标签页不会删除网页历史。脚本只接受本次 Codex 记录里匹配角色、模型和任务名的最终消息；结果缺失时报错，Gemini 汇总仅供参考，以子任务原文为准。

父子会话只读、禁用 Shell，使用临时 HOME 和空工作区，不修改用户 Codex 配置。`--file` 可重复；文件内容会发给 Google，并可能经 Dot 发给 OpenAI，请勿选择含凭据的文件。`--edit` 仅限单任务单文件，在终端预览并手动确认后由本地脚本写回。只支持当前目录内已有的小型 UTF-8 文本，不接受绝对路径、`..` 或链接。长提示可能被网页截断。

## 安全

- 本地网关仅监听 `127.0.0.1:14328`，校验 `Host` 与 `Origin`，拦截外部网页跨站调用
- 公网隧道仅转发沙箱化 MCP 端口（仅能读写指定 `gwb_*` / `t_*` 任务文件，带 48 位随机令牌校验与暴破封禁）
- 不读取其他应用或 Magpie 的登录库

## License

MIT
