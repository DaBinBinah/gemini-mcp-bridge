import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  DEFAULT_LOCAL_HOST,
  DEFAULT_LOCAL_PORT,
  DEFAULT_MCP_PORT,
  DEFAULT_MODELS,
  NPM_CHAT,
  PACKAGE_VERSION,
  PROVIDER_ID,
  PROVIDER_NAME,
  toConfigModel,
} from "./lib/constants.mjs"
import {
  buildModelsListResponse,
  buildProtocolErrorResponse,
  executeProtocolRequest,
  parseAnthropicRequest,
  parseChatRequest,
  parseResponsesRequest,
} from "./lib/translator.mjs"
import { forwardPath, numberOption, servicePorts } from "./lib/options.mjs"
import { defaultDataDir, StateStore } from "./lib/store.mjs"
import { GeminiBrowserDriver } from "./lib/browser-driver.mjs"

const VIRTUAL_BASE_URL = "https://gemini-mcp-bridge.local/v1"
const HERE = path.dirname(fileURLToPath(import.meta.url))

let localServerPromise = null
let localServiceRef = null
let gatewayWatch = null
let directStoreRef = null
let directDriverRef = null

function getDirectDriver() {
  const dir = defaultDataDir()
  if (!directStoreRef || !directDriverRef || directStoreRef.dataDir !== dir) {
    directStoreRef = new StateStore(dir)
    directDriverRef = new GeminiBrowserDriver({ store: directStoreRef })
  }
  return { store: directStoreRef, driver: directDriverRef }
}

function getOption(magpie, key, fallback) {
  try {
    const val = magpie?.option?.(PROVIDER_ID, key)
    return val === undefined ? fallback : val
  } catch {
    return fallback
  }
}

function getBoolOption(magpie, key, fallback = false) {
  const v = getOption(magpie, key, fallback)
  if (typeof v === "boolean") return v
  if (v === "true" || v === "1") return true
  if (v === "false" || v === "0") return false
  return fallback
}

function getNumberOption(magpie, key, fallback) {
  return numberOption(getOption(magpie, key, undefined), fallback)
}

function getServicePorts(magpie, pluginOptions = {}) {
  return servicePorts(
    (key) => getOption(magpie, key, undefined),
    pluginOptions,
    { port: DEFAULT_LOCAL_PORT, mcpPort: DEFAULT_MCP_PORT },
  )
}

async function probeExistingGateway(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(1200),
    })
    if (!res.ok) return null
    const data = await res.json().catch(() => null)
    return data?.ok && data?.service === PROVIDER_ID ? data : null
  } catch {
    return null
  }
}

// After a plugin update the previous version's gateway can keep the port (it lives in a
// long-running plugin host), so requests would hit old code — e.g. "Not found: /chat/completions"
// from gateways older than 1.2.6. Ask it to step down (supported from 1.3.0 on) and take over.
async function retireStaleGateway(port) {
  try {
    const apiKey = new StateStore().get().apiKey
    const res = await fetch(`http://127.0.0.1:${port}/api/internal/retire`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(1500),
    })
    if (!res.ok) return false
    for (let i = 0; i < 20; i++) {
      await new Promise((r) => setTimeout(r, 150))
      if (!(await probeExistingGateway(port))) return true
    }
  } catch {}
  return false
}


function ensureLocalService(port, { mcpPort = null, autoStartTunnel = false } = {}) {
  if (!localServerPromise) {
    localServerPromise = (async () => {
      const existing = await probeExistingGateway(port)
      if (existing) {
        const stale = existing.version && existing.version !== PACKAGE_VERSION
        if (!stale || !(await retireStaleGateway(port))) {
          if (stale) {
            console.error(
              `[${PROVIDER_ID}] gateway v${existing.version} from an older install still owns port ${port}; fully quit and reopen Magpie to load v${PACKAGE_VERSION}`,
            )
          }
          return { port, reused: true, staleVersion: stale ? existing.version : null, stop: async () => {} }
        }
      }
      const m = await import(pathToFileURL(path.join(HERE, "server.mjs")).href)
      const svc = await m.startServer({
        port,
        mcpPort,
        autoStartTunnel,
        silentOnBusy: true,
        releaseOnStdinEnd: Boolean(process.versions?.bun || process.env.MAGPIE_PLUGIN_HOST),
      })
      localServiceRef = svc
      return svc
    })().catch((err) => {
      localServerPromise = null
      console.error(`[${PROVIDER_ID}] failed to start local gateway:`, err?.message || err)
      return null
    })
  }
  return localServerPromise
}

async function stopLocalService() {
  const pending = localServerPromise
  localServerPromise = null
  localServiceRef = null
  const svc = await pending?.catch(() => null)
  try {
    await svc?.stop?.()
  } catch {}
}

function isLocalProxyEnabled(magpie, pluginOptions) {
  if (pluginOptions?.localProxy === false || pluginOptions?.local_proxy === false) return false
  if (pluginOptions?.localProxy === true || pluginOptions?.local_proxy === true) return true
  return getBoolOption(magpie, "local_proxy", true)
}

function watchLocalService(magpie, pluginOptions) {
  let seenOn = false
  const tick = async () => {
    const wanted = isLocalProxyEnabled(magpie, pluginOptions)
    const { port, mcpPort } = getServicePorts(magpie, pluginOptions)
    const autoTunnel = getBoolOption(magpie, "auto_tunnel", false)
    if (wanted) {
      seenOn = true
      await ensureLocalService(port, { mcpPort, autoStartTunnel: autoTunnel })
    } else if (seenOn && localServerPromise) {
      await stopLocalService()
    }
  }
  if (gatewayWatch) clearInterval(gatewayWatch)
  gatewayWatch = setInterval(() => tick().catch(() => {}), 2500)
  gatewayWatch.unref?.()
  return tick().catch(() => {})
}

function parseRemoteAuthKey(rawKey) {
  const s = String(rawKey || "").trim()
  if (!s || s.toLowerCase() === "local") return { mode: "local" }
  try {
    const parsed = JSON.parse(s)
    if (parsed && typeof parsed === "object" && parsed.baseUrl) {
      return {
        mode: "remote",
        baseUrl: String(parsed.baseUrl).replace(/\/+$/, ""),
        apiKey: String(parsed.apiKey || ""),
      }
    }
  } catch {}
  if (s.startsWith("http://") || s.startsWith("https://")) {
    return { mode: "remote", baseUrl: s.replace(/\/+$/, ""), apiKey: "" }
  }
  return { mode: "local", apiKey: s }
}

export const GeminiWebBridgePlugin = async (input = {}, options = {}) => {
  const magpie = input?.magpie
  watchLocalService(magpie, options)

  return {
    auth: {
      provider: PROVIDER_ID,
      options: [
        {
          key: "local_proxy",
          type: "boolean",
          label: "Local Gateway & Console",
          description: "Run local OpenAI/Anthropic gateway and sidebar console on 127.0.0.1",
          default: true,
        },
        {
          key: "port",
          type: "number",
          label: "Local Port",
          description: "Loopback port for the local gateway and console (default 14328)",
          default: DEFAULT_LOCAL_PORT,
        },
        {
          key: "bridge_mode",
          type: "select",
          label: "Bridge Mode",
          description: "dom (direct page, default), auto (MCP when tunnel active), or mcp (DevMode MCP)",
          default: "dom",
          options: [
            { value: "dom", label: "Direct Browser DOM" },
            { value: "auto", label: "Auto (MCP + DOM fallback)" },
            { value: "mcp", label: "Sandboxed MCP (DevMode)" },
          ],
        },
        {
          key: "tool_bridge",
          type: "boolean",
          label: "Tool Call Bridge",
          description: "Bridge OpenAI/Anthropic function tools via prompt tags for coding agents",
          default: true,
        },
        {
          key: "auto_tunnel",
          type: "boolean",
          label: "Auto-Start Cloudflare Tunnel",
          description: "Automatically start a Quick Tunnel for the sandboxed MCP server on startup",
          default: false,
        },
      ],
      methods: [
        {
          type: "api",
          label: "Local Gemini Web Browser (CDP + Sandboxed MCP)",
          prompts: [
            {
              type: "text",
              key: "key",
              message: 'Enter "local" to use your local Chrome Gemini Web DevMode session (or paste a remote gateway URL)',
              placeholder: "local",
            },
          ],
          async callback(inputs = {}) {
            try {
              const raw = String(inputs?.key || "local").trim() || "local"
              return { type: "success", key: raw }
            } catch (err) {
              return { type: "failed", error: err?.message || String(err || "Sign-in failed") }
            }
          },
        },
      ],
      async usage(getAuth) {
        const auth = await getAuth().catch(() => null)
        const parsedAuth = parseRemoteAuthKey(auth?.key)
        if (parsedAuth.mode === "remote") {
          return { error: "Quota card is available in local Chrome mode", windows: [] }
        }
        const localProxyEnabled = isLocalProxyEnabled(magpie, options)
        const { port, mcpPort } = getServicePorts(magpie, options)
        if (localProxyEnabled) {
          const svc = await ensureLocalService(port, { mcpPort })
          if (svc?.driver && typeof svc.driver.getUsage === "function") {
            return svc.driver.getUsage()
          }
          if (svc?.reused) {
            const direct = getDirectDriver()
            if (typeof direct.driver?.getUsage === "function") return direct.driver.getUsage()
          }
        }
        const direct = getDirectDriver()
        if (typeof direct.driver?.getUsage === "function") return direct.driver.getUsage()
        return { error: "Gemini browser driver unavailable", windows: [] }
      },

      async loader(getAuth) {
        const stored = typeof getAuth === "function" ? await getAuth().catch(() => null) : getAuth
        if (!stored) return {}

        const parsedAuth = parseRemoteAuthKey(stored.key || stored.access || "local")

        return {
          apiKey: parsedAuth.apiKey || "gemini-mcp-bridge-local",
          baseURL: parsedAuth.mode === "remote" ? parsedAuth.baseUrl : VIRTUAL_BASE_URL,
          async fetch(reqInput, init = {}) {
            const url = typeof reqInput === "string" ? reqInput : reqInput?.url || ""
            const signal = init?.signal || (typeof reqInput === "object" ? reqInput?.signal : undefined)

            // Forward to remote gateway if configured
            if (parsedAuth.mode === "remote") {
              const target = url.startsWith(VIRTUAL_BASE_URL)
                ? `${parsedAuth.baseUrl}${url.slice(VIRTUAL_BASE_URL.length)}`
                : url
              const headers = new Headers(init?.headers || {})
              if (parsedAuth.apiKey && !headers.has("authorization")) {
                headers.set("authorization", `Bearer ${parsedAuth.apiKey}`)
              }
              return globalThis.fetch(target, { ...init, headers, signal })
            }

            // Read options dynamically on every request (never cached at plugin init)
            const localProxyEnabled = isLocalProxyEnabled(magpie, options)
            const { port, mcpPort } = getServicePorts(magpie, options)
            const bridgeModeOption = getOption(magpie, "bridge_mode", undefined)
            const toolBridge = getBoolOption(magpie, "tool_bridge", true)
            const autoTunnel = getBoolOption(magpie, "auto_tunnel", false)

            const reqMethod = String(init?.method || "GET").toUpperCase()
            const reqPathname = (() => {
              try {
                return new URL(url, `http://${DEFAULT_LOCAL_HOST}:${port}`).pathname
              } catch {
                return "/v1/chat/completions"
              }
            })()

            let activeDriver = null
            let activeStore = null
            if (localProxyEnabled) {
              const svc = await ensureLocalService(port, { mcpPort, autoStartTunnel: autoTunnel })
              if (svc?.reused) {
                const target = `http://${DEFAULT_LOCAL_HOST}:${port}${forwardPath(reqPathname)}`
                const localApiKey = new StateStore().get().apiKey
                const headers = new Headers(init?.headers || {})
                if (localApiKey) headers.set("authorization", `Bearer ${localApiKey}`)
                if (!headers.has("content-type")) headers.set("content-type", "application/json")
                const forwarded = await globalThis.fetch(target, { ...init, headers, signal })
                if (forwarded.status === 404 && svc.staleVersion) {
                  return buildProtocolErrorResponse(
                    "chat",
                    Object.assign(
                      new Error(
                        `旧版本网关 v${svc.staleVersion} 仍占用端口 ${port}（当前插件 v${PACKAGE_VERSION}）。请完全退出 Magpie（⌘Q / Ctrl+Q）后重新打开。`,
                      ),
                      { httpStatus: 503, code: "stale_gateway" },
                    ),
                  )
                }
                return forwarded
              }
              if (!svc?.driver) {
                return buildProtocolErrorResponse(
                  "chat",
                  Object.assign(new Error("Gemini MCP Bridge local service is not running"), {
                    httpStatus: 503,
                    code: "service_unavailable",
                  }),
                )
              }
              activeDriver = svc.driver
              activeStore = svc.store
            } else {
              // local_proxy is off: never start the HTTP gateway (14328) or MCP server (14329)
              if (reqMethod === "GET" && reqPathname.endsWith("/models")) {
                return new Response(JSON.stringify(buildModelsListResponse()), {
                  status: 200,
                  headers: { "Content-Type": "application/json" },
                })
              }
              const direct = getDirectDriver()
              activeStore = direct.store
              activeDriver = direct.driver
            }

            const pathname = (() => {
              try {
                return new URL(url, `http://${DEFAULT_LOCAL_HOST}:${port}`).pathname
              } catch {
                return url
              }
            })()

            if (pathname.endsWith("/models") && (init?.method || "GET").toUpperCase() === "GET") {
              return new Response(JSON.stringify(buildModelsListResponse()), {
                status: 200,
                headers: { "Content-Type": "application/json; charset=utf-8" },
              })
            }

            let body = {}
            try {
              const rawBody =
                typeof init?.body === "string"
                  ? init.body
                  : init?.body instanceof Uint8Array
                    ? Buffer.from(init.body).toString("utf8")
                    : ""
              body = rawBody ? JSON.parse(rawBody) : {}
            } catch {
              return buildProtocolErrorResponse(
                "chat",
                Object.assign(new Error("Invalid JSON request body"), { httpStatus: 400, code: "invalid_request_error" }),
              )
            }

            const isMessages = pathname.endsWith("/messages")
            const isResponses = pathname.endsWith("/responses")
            const parsed = isMessages
              ? parseAnthropicRequest(body)
              : isResponses
                ? parseResponsesRequest(body)
                : parseChatRequest(body)

            const effectiveBridgeMode = String(bridgeModeOption || activeStore?.get?.().bridgeMode || "dom")
            return executeProtocolRequest(parsed, activeDriver, {
              mode: localProxyEnabled ? effectiveBridgeMode : "dom",
              toolBridge,
              timeoutMs: activeStore?.get?.().timeoutMs,
              signal,
              onComplete({ model, usage }) {
                if (usage && typeof magpie?.usage === "function") {
                  try {
                    magpie.usage(PROVIDER_ID, {
                      model,
                      inputTokens: usage.inputTokens,
                      outputTokens: usage.outputTokens,
                    })
                  } catch {}
                }
              },
            })
          },
        }
      },
    },

    async config(config) {
      config.provider ??= {}
      const existing = config.provider[PROVIDER_ID] ?? {}
      const defaultMap = Object.fromEntries(DEFAULT_MODELS.map((m) => [m.id, toConfigModel(m)]))
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        npm: NPM_CHAT,
        api: VIRTUAL_BASE_URL,
        ...existing,
        models: { ...defaultMap, ...(existing.models ?? {}) },
      }
    },

    provider: {
      id: PROVIDER_ID,
      async models(providerOrGetAuth, ctx = {}) {
        const provider = typeof providerOrGetAuth === "object" && providerOrGetAuth !== null ? providerOrGetAuth : {}
        const base = Object.fromEntries(DEFAULT_MODELS.map((m) => [m.id, toConfigModel(m)]))
        return { ...base, ...(provider.models ?? {}) }
      },
    },
  }
}
