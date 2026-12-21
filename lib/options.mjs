// Magpie answers input.magpie.option(provider, key) with a boolean only: it is
// the state of a declared switch. Numeric values set in plugins.yml reach the
// plugin as its options object instead, so a boolean there is never a number.
export function numberOption(value, fallback) {
  if (typeof value === "boolean") return fallback
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

// servicePorts reads the gateway and sandboxed MCP ports: a numeric option
// first, then the plugin options object, then the defaults.
export function servicePorts(read, pluginOptions = {}, defaults = {}) {
  return {
    port: numberOption(read("port"), pluginOptions?.port || defaults.port),
    mcpPort: numberOption(
      read("mcp_port"),
      pluginOptions?.mcp_port || pluginOptions?.mcpPort || defaults.mcpPort,
    ),
  }
}

// Older gateways only route /v1/... — always forward the prefixed path.
export function forwardPath(pathname = "") {
  return /^\/(chat\/completions|responses|messages|models)$/.test(pathname) ? `/v1${pathname}` : pathname
}
