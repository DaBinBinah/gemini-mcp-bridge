<p align="center"><img src="page/icon.png" width="96" alt="Gemini MCP Bridge"></p>

# Gemini MCP Bridge

**Antigravity 额度用完了？** 用这个 [Magpie（喜鹊）](https://github.com/yetone/magpie) 插件切到 Gemini App（网页版），就能留在 Antigravity 里继续读文件、写代码，不用来回复制粘贴。

**原理很简单：** 两边的额度分开算。切换后，Magpie 把请求发给你在 Chrome 里登录的 Gemini 网页，用的是 Gemini App 的额度，不会给 Antigravity 充值。

在 Magpie「发现」里搜索 **`gemini-mcp-bridge`**，安装后按下面的步骤登录。已装好？[直接切换 Antigravity 模型](#在-antigravity-中使用-gemini-网页版)。

> 非官方插件。对话和相关代码会发给 Google，可能保存在 Gemini 历史记录中。请勿发送密钥等敏感信息。网页自动化可能带来账号风险。

## 安装与使用

也可以用命令行安装：

```bash
magpie plugin add gemini-mcp-bridge@1.1.0
magpie plugin login gemini-mcp-bridge
```

1. **登录插件**：在 Magpie 中登录 `Gemini MCP Bridge`，输入 `local`（或远程网关地址）。
2. **登录 Gemini 网页端**：在 Magpie 侧边栏打开 **Gemini MCP Bridge** 控制台，点击 **打开 Gemini DevMode**，在弹出的 Chrome 窗口登录你的 Google 账号。

## 在 Antigravity 中使用 Gemini 网页版

**Gemini 原生直连（开发版）**：在插件控制台「接入其他软件」中默认选中 **Gemini 原生**。按 [Antigravity 网关说明](https://docs.cloud.google.com/gemini/enterprise/docs/ai-developer-tools/deploy-enterprise-gateway) 设置网关地址 `http://127.0.0.1:14328`（不加 `/v1`）、协议 `genai`、模型 `gemini-web-auto`，密钥用控制台的访问密钥，不是 Google API Key。保持插件本地网关与 Chrome 运行，重启 Antigravity。无需开启 MCP 隧道。

**喜鹊自动配置（含 1.1.0）**：在 Magpie 打开 **Agent → Antigravity**，选择 **Gemini Web Auto**（`gemini-mcp-bridge/gemini-web-auto`），重启 Antigravity。[喜鹊会设置 OpenAI 协议](https://usemagpie.ai/docs/zh/antigravity)，不用再手动配置直连。控制台的协议选项不会改写喜鹊或 Antigravity 的设置。

原生接口支持模型列表、文本对话、SSE 流式回复和函数调用，不是完整的 Gemini API。实际模型以 Gemini 网页当前选择为准，不支持上传附件或控制采样参数。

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

## 其他用法（可选）

- **接入 Cherry Studio、Claude Code 等客户端**：OpenAI 地址填 `http://127.0.0.1:14328/v1`，Anthropic 地址填 `http://127.0.0.1:14328`。API Key 使用控制台里的 `gwb_...` 密钥。
- **用 MCP 发送长提示词**：在控制台点击 **启动隧道**，复制 MCP 端点，粘贴到 `gemini.google.com/devmode` 的 MCP 设置中。

> **MCP 隧道默认关闭。** 开启后，完整提示词会写入本地沙箱收件箱，由 Google 服务器通过公网 HTTPS 地址（Cloudflare Quick Tunnel 或自定义域名）拉取。该地址仅由 URL 路径中的随机密钥保护，请勿分享。

## 与 `@magpie-community/opencode-gemini-web-auth`（`gemini-web`）的区别

- **登录和对话**：通过 Chromium CDP（默认端口 `29229`）操作真实 Chrome 标签页，不提取或重放 Google Cookie，不调用私有 `StreamGenerate` 接口。对话可在 Gemini 网页历史中查看。
- **本地网关和控制台**：支持 Gemini 原生 `generateContent` / `streamGenerateContent`、OpenAI Chat Completions、Responses 和 Anthropic Messages 接口。
- **可选 MCP**：沙箱服务（`127.0.0.1:14329`）只提供 `read_inbox` 和 `write_outbox`，不能执行 Shell 命令。启用自动确认后，只对显示本次任务标识的收发工具点击「允许一次」。

## 安全

- 本地网关仅监听 `127.0.0.1:14328`，校验 `Host` 与 `Origin`，拦截外部网页跨站调用
- 公网隧道仅转发沙箱化 MCP 端口（仅能读写指定 `gwb_*` / `t_*` 任务文件，带 48 位随机令牌校验与暴破封禁）
- 不读取其他应用或 Magpie 的登录库

## License

MIT
