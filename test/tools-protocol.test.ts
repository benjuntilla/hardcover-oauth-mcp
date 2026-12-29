/**
 * The sessionful 2025 revisions of the MCP server: initialization hands out a
 * session (and, from 2025-11-25, the server's icons), and the tool list only
 * shows what the connection's scopes allow.
 */
import { Array as Arr, Effect, ManagedRuntime, Option, Schema, String as Str, Struct, pipe } from "effect"
import { MCP_ORIGIN, post, toolHarness } from "#test/tools-harness.ts"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import type { ToolHarness } from "#test/tools-harness.ts"

const CURRENT_PROTOCOL = "2026-07-28"
const SESSION_PROTOCOL = "2025-06-18"
const ICONS_PROTOCOL = "2025-11-25"
const SITE_PUBLIC = new URL("../site/public", import.meta.url).pathname
const REGISTRY_ENTRY = new URL("../server.json", import.meta.url).pathname
const ACCEPTED = 202
const NOT_FOUND = 404
const METHOD_NOT_FOUND = -32_601
/** Five minutes. */
const LIST_TTL_MS = 300_000
const DATA_PREFIX = "data:"
const JSON_START = "{"
const JSON_NULL_TEXT = "null"

const runtime = ManagedRuntime.make(toolHarness({ headers: {}, scopes: new Set(["read:me:content", "read:catalog"]) }))

const Initialized = Schema.Struct({ protocolVersion: Schema.String })
const ToolList = Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) })
const ToolCalled = Schema.Struct({ isError: Schema.Boolean })
const InitializeMessage = Schema.fromJsonString(Schema.Struct({ result: Initialized }))
const Icon = Schema.Struct({ src: Schema.String })
const ServerInfo = Schema.Struct({ icons: Schema.Array(Icon), version: Schema.String, websiteUrl: Schema.String })
/** The parts of the MCP Registry entry that must agree with what the server reports. */
const RegistryEntry = Schema.Struct({
  icons: Schema.Array(Icon),
  remotes: Schema.Array(Schema.Struct({ url: Schema.String })),
  version: Schema.String,
  websiteUrl: Schema.String,
})
const IconsMessage = Schema.fromJsonString(Schema.Struct({ result: Schema.Struct({ serverInfo: ServerInfo }) }))
const ToolListMessage = Schema.fromJsonString(Schema.Struct({ result: ToolList }))
const Discovered = Schema.Struct({ capabilities: Schema.Struct({ tools: Schema.Struct({ listChanged: Schema.Boolean }) }) })
const DiscoverMessage = Schema.fromJsonString(Schema.Struct({ result: Discovered }))
const Cached = Schema.Struct({ cacheScope: Schema.String, ttlMs: Schema.Int })
const CachedMessage = Schema.fromJsonString(Schema.Struct({ result: Cached }))
const ErrorMessage = Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ code: Schema.Int }) }))
const ToolCallMessage = Schema.fromJsonString(Schema.Struct({ result: ToolCalled }))

type SessionHeaders = Readonly<Record<string, string>>

/**
 * The JSON-RPC message in a JSON or single-event SSE body, as JSON text.
 * @param {Response} response The handler's response.
 * @returns {Effect.Effect<string>} The message's JSON text.
 */
const messageText = (response: Response): Effect.Effect<string> =>
  Effect.promise(() => response.text()).pipe(
    Effect.map((text) =>
      pipe(text, Str.startsWith(JSON_START))
        ? text
        : pipe(
            text,
            Str.split("\n"),
            Arr.findFirst(Str.startsWith(DATA_PREFIX)),
            Option.map(Str.slice(DATA_PREFIX.length)),
            Option.getOrElse(() => JSON_NULL_TEXT),
          ),
    ),
  )

const initialize = Effect.gen(function* initialize() {
  const init = yield* post({
    body: {
      id: 1,
      jsonrpc: "2.0",
      method: "initialize",
      params: { capabilities: {}, clientInfo: { name: "test", version: "1" }, protocolVersion: SESSION_PROTOCOL },
    },
    headers: {},
  })
  const sessionId = pipe(
    Option.fromNullishOr(init.headers.get("mcp-session-id")),
    Option.getOrElse(() => ""),
  )
  expect(sessionId).toBeTruthy()
  const initialized = yield* messageText(init).pipe(Effect.flatMap(Schema.decodeEffect(InitializeMessage)))
  expect(initialized.result.protocolVersion).toBe(SESSION_PROTOCOL)
  return { "mcp-protocol-version": SESSION_PROTOCOL, "mcp-session-id": sessionId }
})

const listsScopedTools = (inSession: SessionHeaders): Effect.Effect<void, Schema.SchemaError, ToolHarness> =>
  Effect.gen(function* listScopedTools() {
    const initialized = yield* post({ body: { jsonrpc: "2.0", method: "notifications/initialized" }, headers: inSession })
    expect(initialized.status).toBe(ACCEPTED)
    const listed = yield* post({ body: { id: 2, jsonrpc: "2.0", method: "tools/list" }, headers: inSession })
    const list = yield* messageText(listed).pipe(Effect.flatMap(Schema.decodeEffect(ToolListMessage)))
    const names = pipe(
      list.result.tools,
      Arr.map((tool) => tool.name),
    )
    expect(names).toContain("hardcover_search")
    expect(names).toContain("hardcover_query")
    expect(names).not.toContain("hardcover_set_status")
    expect(names).not.toContain("hardcover_mutate")
  })

const callsInSession = (inSession: SessionHeaders): Effect.Effect<void, Schema.SchemaError, ToolHarness> =>
  Effect.gen(function* callInSession() {
    const params = { arguments: { id: 100 }, name: "hardcover_get_book" }
    const called = yield* post({ body: { id: 3, jsonrpc: "2.0", method: "tools/call", params }, headers: inSession })
    const call = yield* messageText(called).pipe(Effect.flatMap(Schema.decodeEffect(ToolCallMessage)))
    expect(call.result.isError).toBe(false)
    const unknownSession = Struct.assign(inSession, { "mcp-session-id": "nope" })
    const unknown = yield* post({ body: { id: 4, jsonrpc: "2.0", method: "tools/list" }, headers: unknownSession })
    expect(unknown.status).toBe(NOT_FOUND)
  })

const RegistryEntryJson = Schema.fromJsonString(RegistryEntry)
const readRegistryEntry = Effect.promise(() => Bun.file(REGISTRY_ENTRY).text())
const registryEntry = readRegistryEntry.pipe(Effect.flatMap(Schema.decodeEffect(RegistryEntryJson)))

/** Where the public instance serves the server; server.json must point there. */
const PRODUCTION_ORIGIN = "https://hardcover.benjuntilla.com"

/**
 * The URLs of some icons or remotes.
 * @param {ReadonlyArray} items Things with a `src` or `url`.
 * @returns {ReadonlyArray<string>} Their URLs.
 */
const urlsOf = (items: ReadonlyArray<Readonly<{ src: string } | { url: string }>>): ReadonlyArray<string> =>
  pipe(
    items,
    Arr.map((item) => ("src" in item ? item.src : item.url)),
  )

/**
 * The same paths on the production origin, so the test server's icons can be compared with server.json.
 * @param {ReadonlyArray<string>} urls URLs on any origin.
 * @returns {ReadonlyArray<string>} Them on the production origin.
 */
const onProduction = (urls: ReadonlyArray<string>): ReadonlyArray<string> =>
  pipe(
    urls,
    Arr.map((url) => `${PRODUCTION_ORIGIN}${new URL(url).pathname}`),
  )

const servesIcons = Effect.gen(function* servesIcons() {
  const init = yield* post({
    body: {
      id: 1,
      jsonrpc: "2.0",
      method: "initialize",
      params: { capabilities: {}, clientInfo: { name: "test", version: "1" }, protocolVersion: ICONS_PROTOCOL },
    },
    headers: {},
  })
  const message = yield* messageText(init).pipe(Effect.flatMap(Schema.decodeEffect(IconsMessage)))
  const served = yield* pipe(
    message.result.serverInfo.icons,
    Effect.forEach(
      (icon) =>
        Effect.promise(() => Bun.file(`${SITE_PUBLIC}${new URL(icon.src).pathname}`).exists()).pipe(
          Effect.map((exists) => ({ exists, src: icon.src })),
        ),
      { concurrency: 1 },
    ),
  )
  expect(served).toEqual([
    { exists: true, src: `${MCP_ORIGIN}/icon-48.png` },
    { exists: true, src: `${MCP_ORIGIN}/icon-512.png` },
  ])
  const entry = yield* registryEntry
  expect({
    icons: urlsOf(entry.icons),
    remotes: urlsOf(entry.remotes),
    version: entry.version,
    websiteUrl: entry.websiteUrl,
  }).toEqual({
    icons: onProduction(urlsOf(message.result.serverInfo.icons)),
    remotes: [`${PRODUCTION_ORIGIN}/mcp`],
    version: message.result.serverInfo.version,
    websiteUrl: message.result.serverInfo.websiteUrl,
  })
})

/**
 * One request over the sessionless 2026-07-28 revision.
 * @param {string} method The JSON-RPC method.
 * @param {Schema.JsonObject} params Its params; `_meta` is added.
 * @returns {Effect.Effect<Response, Schema.SchemaError, ToolHarness>} The handler's response.
 */
const currentRequest = (method: string, params: Schema.JsonObject): Effect.Effect<Response, Schema.SchemaError, ToolHarness> =>
  post({
    body: {
      id: 1,
      jsonrpc: "2.0",
      method,
      params: Struct.assign(params, {
        _meta: {
          "io.modelcontextprotocol/clientCapabilities": {},
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
          "io.modelcontextprotocol/protocolVersion": CURRENT_PROTOCOL,
        },
      }),
    },
    headers: { "mcp-method": method, "mcp-protocol-version": CURRENT_PROTOCOL },
  })

const refusesSubscriptions = Effect.gen(function* refusesSubscriptions() {
  const discovery = yield* currentRequest("server/discover", {})
  const discovered = yield* messageText(discovery).pipe(Effect.flatMap(Schema.decodeEffect(DiscoverMessage)))
  expect(discovered.result.capabilities.tools.listChanged).toBe(false)
  const listen = yield* currentRequest("subscriptions/listen", { notifications: { toolsListChanged: true } })
  const refused = yield* messageText(listen).pipe(Effect.flatMap(Schema.decodeEffect(ErrorMessage)))
  expect(refused.error.code).toBe(METHOD_NOT_FOUND)
})

const cacheableLists = Effect.gen(function* cacheableLists() {
  const hints = yield* Effect.forEach(
    ["server/discover", "tools/list"],
    (method) => currentRequest(method, {}).pipe(Effect.flatMap(messageText), Effect.flatMap(Schema.decodeEffect(CachedMessage))),
    { concurrency: 1 },
  )
  const expected = { result: { cacheScope: "private", ttlMs: LIST_TTL_MS } }
  expect(hints).toEqual([expected, expected])
})

const sessionFlow = Effect.gen(function* sessionFlow() {
  const inSession = yield* initialize
  yield* listsScopedTools(inSession)
  yield* callsInSession(inSession)
})

describe("protocol", () => {
  beforeAll(() => runtime.context())

  afterAll(() => runtime.dispose())

  test("2025-06-18 clients get a session, and only the tools their scopes allow", () => runtime.runPromise(sessionFlow))

  test("2026-07-28 clients are told there are no change notifications to listen for", () => runtime.runPromise(refusesSubscriptions))

  test("2026-07-28 clients may reuse the tool list for a few minutes", () => runtime.runPromise(cacheableLists))

  test("2025-11-25 clients get icons that the site serves from the server's own origin, matching server.json", () =>
    runtime.runPromise(servesIcons))
})
