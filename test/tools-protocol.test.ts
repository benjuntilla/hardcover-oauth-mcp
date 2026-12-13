/**
 * The sessionful 2025 revisions of the MCP server: initialization hands out a
 * session (and, from 2025-11-25, the server's icons), the tool and prompt lists
 * only show what the connection's scopes allow, and MCP Apps hosts get the
 * books view.
 */
import { Array as Arr, Effect, ManagedRuntime, Option, Schema, String as Str, Struct, pipe } from "effect"
import { MCP_ORIGIN, clearCalls, post, sent, toolHarness } from "#test/tools-harness.ts"
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import type { ToolHarness } from "#test/tools-harness.ts"

const SESSION_PROTOCOL = "2025-06-18"
const ICONS_PROTOCOL = "2025-11-25"
const SITE_PUBLIC = new URL("../site/public", import.meta.url).pathname
const REGISTRY_ENTRY = new URL("../server.json", import.meta.url).pathname
const ACCEPTED = 202
const NOT_FOUND = 404
const DATA_PREFIX = "data:"
const JSON_START = "{"
const JSON_NULL_TEXT = "null"

const runtime = ManagedRuntime.make(toolHarness(new Set(["read:me:content", "read:catalog"])))
const reader = ManagedRuntime.make(toolHarness(new Set(["read:library"])))
const libraryRuntime = ManagedRuntime.make(toolHarness(new Set(["read:library", "write:library", "read:goals"])))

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
const ToolCallMessage = Schema.fromJsonString(Schema.Struct({ result: ToolCalled }))
const PromptList = Schema.Struct({ prompts: Schema.Array(Schema.Struct({ name: Schema.String })) })
const PromptListMessage = Schema.fromJsonString(Schema.Struct({ result: PromptList }))
const PromptText = Schema.Struct({ content: Schema.Struct({ text: Schema.String }) })
const PromptMessages = Schema.Struct({ messages: Schema.Array(PromptText) })
const PromptMessage = Schema.fromJsonString(Schema.Struct({ result: PromptMessages }))
const Completion = Schema.Struct({ completion: Schema.Struct({ values: Schema.Array(Schema.String) }) })
const CompletionMessage = Schema.fromJsonString(Schema.Struct({ result: Completion }))
const ViewUri = Schema.Struct({ resourceUri: Schema.String })
const ViewLink = Schema.Struct({ ui: Schema.optionalKey(ViewUri) })
const LinkedTool = Schema.Struct({ meta: Schema.optionalKey(ViewLink), name: Schema.String }).pipe(Schema.encodeKeys({ meta: "_meta" }))
const LinkedTools = Schema.Struct({ tools: Schema.Array(LinkedTool) })
const LinkedToolsMessage = Schema.fromJsonString(Schema.Struct({ result: LinkedTools }))
const ViewCsp = Schema.Struct({ resourceDomains: Schema.Array(Schema.String) })
const ViewPolicy = Schema.Struct({ ui: Schema.Struct({ csp: ViewCsp }) })
const ViewContents = Schema.Struct({ meta: ViewPolicy, mimeType: Schema.String, text: Schema.String }).pipe(
  Schema.encodeKeys({ meta: "_meta" }),
)
const ViewRead = Schema.Struct({ contents: Schema.Array(ViewContents) })
const ViewMessage = Schema.fromJsonString(Schema.Struct({ result: ViewRead }))
const BOOKS_VIEW = "ui://hardcover/books"
const TITLE_REQUESTS = 1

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

/**
 * Sends one request in a session.
 * @param {object} options The session and the request.
 * @param {SessionHeaders} options.inSession The session's headers.
 * @param {string} options.method The method.
 * @param {unknown} options.params Its params, if any.
 * @returns {Effect.Effect<string, Schema.SchemaError, ToolHarness>} The answer's JSON text.
 */
const ask = (options: {
  readonly inSession: SessionHeaders
  readonly method: string
  readonly params?: unknown
}): Effect.Effect<string, Schema.SchemaError, ToolHarness> =>
  post({ body: { id: 9, jsonrpc: "2.0", method: options.method, params: options.params }, headers: options.inSession }).pipe(
    Effect.flatMap(messageText),
  )

const promptNames = (inSession: SessionHeaders): Effect.Effect<ReadonlyArray<string>, Schema.SchemaError, ToolHarness> =>
  ask({ inSession, method: "prompts/list" }).pipe(
    Effect.flatMap(Schema.decodeEffect(PromptListMessage)),
    Effect.map(({ result }) =>
      pipe(
        result.prompts,
        Arr.map((prompt) => prompt.name),
      ),
    ),
  )

const completesFromOneRequest = (inSession: SessionHeaders): Effect.Effect<void, Schema.SchemaError, ToolHarness> =>
  Effect.gen(function* completeFromOneRequest() {
    yield* clearCalls
    const params = { argument: { name: "book", value: "du" }, ref: { name: "log_progress", type: "ref/prompt" } }
    const complete = ask({ inSession, method: "completion/complete", params }).pipe(Effect.flatMap(Schema.decodeEffect(CompletionMessage)))
    const first = yield* complete
    const again = yield* complete
    expect([first.result.completion.values, again.result.completion.values]).toEqual([["Dune"], ["Dune"]])
    expect(yield* sent("GetLibrary")).toHaveLength(TITLE_REQUESTS)
  })

const fillsArguments = (inSession: SessionHeaders): Effect.Effect<void, Schema.SchemaError, ToolHarness> =>
  Effect.gen(function* fillArguments() {
    const params = { arguments: { book: "Dune", rating: "4.5" }, name: "finish_book" }
    const prompt = yield* ask({ inSession, method: "prompts/get", params }).pipe(Effect.flatMap(Schema.decodeEffect(PromptMessage)))
    const [message] = prompt.result.messages
    expect(message?.content.text).toBe("I finished Dune today. Mark it as read on Hardcover and rate it 4.5 stars.")
  })

const readOnlyPrompts = Effect.gen(function* readOnlyPrompts() {
  const inSession = yield* initialize
  expect(yield* promptNames(inSession)).toEqual(["pick_next_read"])
})

const completesTitles = Effect.gen(function* completesTitles() {
  const inSession = yield* initialize
  expect(yield* promptNames(inSession)).toEqual(["log_progress", "finish_book", "pick_next_read", "year_in_review"])
  yield* completesFromOneRequest(inSession)
  yield* fillsArguments(inSession)
})

const servesBooksView = Effect.gen(function* servesBooksView() {
  const inSession = yield* initialize
  const listed = yield* ask({ inSession, method: "tools/list" }).pipe(Effect.flatMap(Schema.decodeEffect(LinkedToolsMessage)))
  const linked = pipe(
    listed.result.tools,
    Arr.filter((tool) => tool.meta?.ui?.resourceUri === BOOKS_VIEW),
    Arr.map((tool) => tool.name),
  )
  expect(linked).toEqual(["hardcover_list_library", "hardcover_currently_reading"])
  const read = yield* ask({ inSession, method: "resources/read", params: { uri: BOOKS_VIEW } }).pipe(
    Effect.flatMap(Schema.decodeEffect(ViewMessage)),
  )
  const [view] = read.result.contents
  expect(view?.mimeType).toBe("text/html;profile=mcp-app")
  expect(view?.meta.ui.csp.resourceDomains).toEqual(["https://assets.hardcover.app"])
  expect(view?.text).toContain('<script type="module">')
})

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
    Effect.forEach((icon) =>
      Effect.promise(() => Bun.file(`${SITE_PUBLIC}${new URL(icon.src).pathname}`).exists()).pipe(
        Effect.map((exists) => ({ exists, src: icon.src })),
      ),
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

const sessionFlow = Effect.gen(function* sessionFlow() {
  const inSession = yield* initialize
  yield* listsScopedTools(inSession)
  expect(yield* promptNames(inSession)).toEqual([])
  yield* callsInSession(inSession)
})

describe("protocol", () => {
  beforeAll(() => Promise.all([runtime.context(), libraryRuntime.context(), reader.context()]))

  afterAll(() => Promise.all([runtime.dispose(), libraryRuntime.dispose(), reader.dispose()]))

  test("2025-06-18 clients get a session, and only the tools and prompts their scopes allow", () => runtime.runPromise(sessionFlow))

  test("2025-11-25 clients get icons that the site serves from the server's own origin, matching server.json", () =>
    runtime.runPromise(servesIcons))

  test("read-only library access grants recommendations but not writes or goal summaries", () => reader.runPromise(readOnlyPrompts))

  test("library connections get prompts whose book titles complete from one Hardcover request a minute", () =>
    libraryRuntime.runPromise(completesTitles))

  test("MCP Apps hosts get the books view, with its sandbox policy, for the library tools", () => reader.runPromise(servesBooksView))
})
