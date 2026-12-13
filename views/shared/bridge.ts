/**
 * The view side of MCP Apps (`io.modelcontextprotocol/ui`, revision 2026-01-26): JSON-RPC 2.0 over `postMessage`
 * with the host. Hand-written rather than `@modelcontextprotocol/ext-apps`, whose MCP SDK and zod dependencies would
 * add over 100 KB to every view.
 */
import { isRecord, objectAt } from "#views/shared/json.ts"
import type { JsonObject } from "#views/shared/json.ts"

const PROTOCOL_VERSION = "2026-01-26"
const JSONRPC = "2.0"
const NEXT = 1
const METHOD_NOT_FOUND = -32_601

interface ViewEvents {
  /** The arguments the tool was called with; sent once, before the result. */
  readonly onToolInput: (args: JsonObject) => void
  /** The tool's `CallToolResult`. */
  readonly onToolResult: (result: JsonObject) => void
  /** The host's theme and styles: all of them at start, then each partial update. */
  readonly onHostContext: (context: JsonObject) => void
}

const INITIALIZE_ID = 1
let lastRequestId = INITIALIZE_ID
let hostCapabilities: JsonObject = {}

/**
 * The host frames this document in a sandbox, so it can have an opaque origin.
 * @param {JsonObject} message The message without the JSON-RPC version.
 */
const send = (message: JsonObject): void => {
  const envelope = { jsonrpc: JSONRPC }
  globalThis.parent.postMessage(Object.assign(envelope, message), "*")
}

/**
 * Handles one notification or request from the host.
 * @param {JsonObject} message A message with a `method`.
 * @param {ViewEvents} events What the view does with each one.
 */
const receive = (message: JsonObject, events: ViewEvents): void => {
  const params = objectAt(message, "params")
  if ("id" in message) {
    const supported = message.method === "ping" || message.method === "ui/resource-teardown"
    send(supported ? { id: message.id, result: {} } : { error: { code: METHOD_NOT_FOUND, message: "Method not found" }, id: message.id })
    return
  }
  if (message.method === "ui/notifications/tool-input") {
    events.onToolInput(objectAt(params, "arguments"))
  } else if (message.method === "ui/notifications/tool-result") {
    events.onToolResult(params)
  } else if (message.method === "ui/notifications/host-context-changed") {
    events.onHostContext(params)
  }
}

/**
 * Tells the host the document's height, so it can size the frame to fit. Width follows the frame.
 */
const reportSize = (): void => {
  const root = document.documentElement
  const { height } = root.style
  root.style.height = "max-content"
  const contentHeight = Math.ceil(root.getBoundingClientRect().height)
  root.style.height = height
  send({ method: "ui/notifications/size-changed", params: { height: contentHeight, width: Math.ceil(globalThis.innerWidth) } })
}

/**
 * Finishes the handshake once the host has answered `ui/initialize`.
 * @param {unknown} initialized The host's `McpUiInitializeResult`.
 * @param {ViewEvents} events What the view does with the host's messages.
 */
const start = (initialized: unknown, events: ViewEvents): void => {
  hostCapabilities = objectAt(initialized, "hostCapabilities")
  events.onHostContext(objectAt(initialized, "hostContext"))
  send({ method: "ui/notifications/initialized", params: {} })
  new ResizeObserver(reportSize).observe(document.body)
}

/**
 * Connects to the host: listens for its messages, then starts the `ui/initialize` handshake. The host sends the tool's
 * input and result once the handshake is done.
 * @param {ViewEvents} events What the view does with the host's messages.
 */
const connect = (events: ViewEvents): void => {
  let initialized = false
  globalThis.addEventListener("message", (event: MessageEvent<unknown>) => {
    if (event.source !== globalThis.parent || !isRecord(event.data) || event.data.jsonrpc !== JSONRPC) {
      return
    }
    if (typeof event.data.method === "string") {
      receive(event.data, events)
    } else if (!initialized && event.data.id === INITIALIZE_ID && isRecord(event.data.result)) {
      initialized = true
      start(event.data.result, events)
    }
  })
  send({
    id: INITIALIZE_ID,
    method: "ui/initialize",
    params: {
      appCapabilities: { availableDisplayModes: ["inline"] },
      appInfo: { name: "hardcover-oauth-mcp", version: "0.1.0" },
      protocolVersion: PROTOCOL_VERSION,
    },
  })
}

/**
 * Opens a URL in the user's browser: through the host when it offers to, otherwise as a new window, which the host's
 * sandbox may block.
 * @param {string} url The URL.
 */
const openLink = (url: string): void => {
  if (isRecord(hostCapabilities.openLinks)) {
    lastRequestId += NEXT
    send({ id: lastRequestId, method: "ui/open-link", params: { url } })
    return
  }
  globalThis.open(url, "_blank", "noopener")
}

export { connect, openLink }
