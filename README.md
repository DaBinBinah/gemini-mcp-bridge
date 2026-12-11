<p align="center"><img src="page/icon.png" width="96" alt="Gemini MCP Bridge"></p>

# Gemini MCP Bridge (`gemini-mcp-bridge`)

用你自己的 Google Gemini 网页端（`gemini.google.com/devmode`），通过 **沙箱化 MCP（`read_inbox` / `write_outbox`）+ Chromium CDP** 桥接到 [Magpie](https://github.com/yetone/magpie) 与 OpenAI / Anthropic 客户端，无需逆向 Google 私有接口，自带本地网关与控制台。

Gemini 网页版和 Google Antigravity 的额度是分开算的。这个 MCP 插件让 Magpie 调用 Gemini 网页版，用的是网页端额度，不占 Antigravity 的额度。

**magpie 喜鹊插件名称：keywords：`gemini-mcp-bridge`**

> 非官方插件，与 Google 无关，属于浏览器网页桥接方案，账号风险自负。

## 工作原理

1. **沙箱化 MCP 服务（`127.0.0.1:14329`）**：仅暴露两个受限工具 `read_inbox` 与 `write_outbox`（无 Shell、无全盘读写），支持通过 Cloudflare Quick Tunnel 或自定义域名映射为 HTTPS MCP 端点。
2. **Chromium CDP 驱动**：复用本机 Chrome CDP（或独立持久化配置目录），在 `gemini.google.com/devmode` 自动发送短指令、自动确认 MCP 工具卡片；未连 MCP 时自动回落为页面 DOM 捕获。
3. **Magpie 插件 + 本地网关（`127.0.0.1:14328`）**：提供 OpenAI（`/v1/chat/completions`、`/v1/responses`）和 Anthropic（`/v1/messages`）接口、SSE 心跳保活、工具调用桥接，以及 Magpie 侧边栏控制台。

## 安装与使用

```bash
magpie plugin add github:DaBinBinah/gemini-mcp-bridge
magpie plugin login gemini-mcp-bridge
```

1. **登录插件**：在 Magpie 中登录 `Gemini MCP Bridge`，输入 `local`（或远程网关地址）。
2. **登录 Gemini 网页端**：在 Magpie 侧边栏打开 **Gemini MCP Bridge** 控制台，点击 **打开 Gemini DevMode**，在弹出的 Chrome 窗口登录你的 Google 账号。
3. **连接 MCP（推荐，支持超长上下文）**：在控制台点击 **启动隧道** → 复制 MCP 端点 → 粘贴到 `gemini.google.com/devmode` 的 MCP 设置中即可。
4. **给其他客户端用（可选）**：
   - OpenAI 接口：`http://127.0.0.1:14328/v1`
   - Anthropic 接口：`http://127.0.0.1:14328`
   - API Key：填控制台里的 `gwb_...` 密钥

## 安全

- 本地网关仅监听 `127.0.0.1:14328`，校验 `Host` 与 `Origin`，拦截外部网页跨站调用
- 公网隧道仅转发沙箱化 MCP 端口（仅能读写指定 `gwb_*` / `t_*` 任务文件，带 48 位随机令牌校验与暴破封禁）
- 不读取其他应用或 Magpie 的登录库

## License

MIT
