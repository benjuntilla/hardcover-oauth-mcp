/**
 * MCP sessions over a restart of their Durable Object: new servers and a new store over the same storage. The servers
 * are the real ones, and the tool called reads only the bundled API schema, so nothing reaches Hardcover.
 */
import { Array as Arr, Clock, Effect, Schema, String as Str, Struct } from "effect"
import { MAX_SESSIONS, SESSION_TTL_MS, StoredSessions } from "#src/connection/stored-sessions.ts"
import { STATE, connectionStorage } from "#test/connection-storage.ts"
import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import type { ConnectionStorage } from "#test/connection-storage.ts"
import { ConnectionStore } from "#src/connection/storage.ts"
import { CooldownStore } from "#src/connection/cooldown.ts"
import { FakeStorage } from "#test/fake-storage.ts"
import { McpServers } from "#src/connection/mcp.ts"
import type { SessionServer } from "#src/connection/sessions.ts"
import { serveSession } from "#src/connection/sessions.ts"

const MCP_URL = "https://mcp.example.test/mcp"
const PROTOCOL = "2025-06-18"
const LATEST_WITH_SESSIONS = "2025-11-25"
const CLIENT_INFO = { name: "test", version: "1" }
const SESSIONS_KEY = "sessions"
const SESSION_HEADER = "mcp-session-id"
const READ_SCOPES = ["read:me:content", "read:catalog"]
const MORE_SCOPES = [...READ_SCOPES, "write:library", "read:library"]
const OK = 200
const NO_CONTENT = 204
const UNAUTHORIZED = 401
const NOT_FOUND = 404
const CONCURRENT_CALLS = 3
const ONE = 1
const SECOND_MS = 1000
/** Longer than any `initialize` message that is stored. */
const LONG_NAME = 5000

/** One life of the Durable Object: what it keeps in memory. */
interface Isolate {
  readonly servers: McpServers
  readonly store: ConnectionStore
}

/** A request in the 2025 protocol style. */
interface Message {
  readonly body?: Schema.JsonObject
  readonly method?: "DELETE" | "POST"
  readonly protocol?: string
  readonly scopes?: ReadonlyArray<string>
  readonly session?: string
}

const JsonText = Schema.fromJsonString(Schema.Unknown)

const TOOL_CALL = {
  id: 2,
  jsonrpc: "2.0",
  method: "tools/call",
  params: { arguments: { search: "goal" }, name: "hardcover_find_operations" },
}

const initializeBody = (options: { readonly name: string; readonly protocolVersion: string }): Schema.JsonObject => ({
  id: 1,
  jsonrpc: "2.0",
  method: "initialize",
  params: {
    capabilities: { roots: {} },
    clientInfo: Struct.assign(CLIENT_INFO, { name: options.name }),
    protocolVersion: options.protocolVersion,
  },
})

const start = (fake: ConnectionStorage): Isolate => ({
  servers: new McpServers({
    accessToken: () => Promise.resolve({ ok: true, token: "a1" }),
    cooldown: () => new CooldownStore(new FakeStorage()),
    graphqlUrl: "https://hardcover.test/graphql",
  }),
  store: new ConnectionStore(fake.storage),
})

const requestOf = (message: Message): Effect.Effect<Request> =>
  Effect.gen(function* buildRequest() {
    const headers = new Headers({ accept: "application/json, text/event-stream", "content-type": "application/json" })
    if (message.session !== undefined) {
      headers.set(SESSION_HEADER, message.session)
      headers.set("mcp-protocol-version", message.protocol ?? PROTOCOL)
    }
    if (message.method === "DELETE") {
      return new Request(MCP_URL, { headers, method: "DELETE" })
    }
    const body = yield* Schema.encodeEffect(JsonText)(message.body ?? TOOL_CALL).pipe(Effect.orDie)
    return new Request(MCP_URL, { body, headers, method: "POST" })
  })

const send = (isolate: Isolate, message: Message): Effect.Effect<Response> =>
  Effect.gen(function* sendMessage() {
    const request = yield* requestOf(message)
    const grant = { librarianRoles: null, scopes: message.scopes ?? READ_SCOPES, supporter: false }
    return yield* isolate.servers.serve(request, grant, isolate.store)
  })

const open = (isolate: Isolate, options: { readonly name?: string; readonly protocolVersion?: string } = {}): Effect.Effect<string> =>
  Effect.gen(function* openSession() {
    const body = initializeBody({ name: options.name ?? CLIENT_INFO.name, protocolVersion: options.protocolVersion ?? PROTOCOL })
    const response = yield* send(isolate, { body })
    expect(response.status).toBe(OK)
    return response.headers.get(SESSION_HEADER) ?? ""
  })

/** The tool call is answered with a result, and the status alone would not show a failed tool. */
const expectWorks = (isolate: Isolate, message: Message): Effect.Effect<void> =>
  Effect.gen(function* callTool() {
    const response = yield* send(isolate, message)
    const text = yield* Effect.promise(() => response.text())
    expect(response.status).toBe(OK)
    expect(text).toContain('"isError":false')
    expect(response.headers.get("mcp-protocol-version")).toBe(message.protocol ?? PROTOCOL)
  })

const expectGone = (isolate: Isolate, message: Message): Effect.Effect<void> =>
  Effect.gen(function* callUnknown() {
    expect((yield* send(isolate, message)).status).toBe(NOT_FOUND)
  })

const survives = Effect.gen(function* survives() {
  const fake = connectionStorage(STATE)
  const before = start(fake)
  const session = yield* open(before)
  yield* expectWorks(before, { session })
  const after = start(fake)
  yield* expectWorks(after, { session })
  yield* expectWorks(after, { session })
  yield* expectWorks(start(fake), { session })
  // The start of the session is the only write.
  expect(fake.writes).toEqual([SESSIONS_KEY])
})

const negotiated = Effect.gen(function* negotiated() {
  const fake = connectionStorage(STATE)
  const session = yield* open(start(fake), { protocolVersion: "2099-01-01" })
  yield* expectWorks(start(fake), { protocol: LATEST_WITH_SESSIONS, session })
})

const droppedVersion = Effect.gen(function* droppedVersion() {
  const fake = connectionStorage(STATE)
  const session = yield* open(start(fake))
  const stored = yield* Schema.decodeUnknownEffect(StoredSessions)(fake.entries.get(SESSIONS_KEY)).pipe(Effect.orDie)
  const old = "2024-11-05"
  const older = Arr.map(stored, (one) =>
    Struct.assign(one, { initialize: Str.replace(PROTOCOL, old)(one.initialize), protocolVersion: old }),
  )
  fake.entries.set(SESSIONS_KEY, older)
  yield* expectGone(start(fake), { session })
})

const unknown = Effect.gen(function* unknown() {
  const fake = connectionStorage(STATE)
  const before = start(fake)
  // A connection stored before sessions were.
  yield* expectGone(before, { session: "nope" })
  const session = yield* open(before)
  yield* expectGone(before, { session: "nope" })
  const after = start(fake)
  yield* expectWorks(after, { session })
  yield* expectGone(after, { session: "nope" })
})

const ended = Effect.gen(function* ended() {
  const fake = connectionStorage(STATE)
  const before = start(fake)
  const session = yield* open(before)
  const other = yield* open(before)
  const after = start(fake)
  expect((yield* send(after, { method: "DELETE", session })).status).toBe(NO_CONTENT)
  yield* expectGone(after, { session })
  yield* expectGone(start(fake), { session })
  yield* expectWorks(start(fake), { session: other })
})

const capped = Effect.gen(function* capped() {
  const fake = connectionStorage(STATE)
  const before = start(fake)
  const oldest = yield* open(before)
  const second = yield* open(before)
  yield* Effect.forEach(Arr.range(ONE, MAX_SESSIONS - ONE), () => open(before), { concurrency: 1 })
  expect(fake.entries.get(SESSIONS_KEY)).toHaveLength(MAX_SESSIONS)
  // Dropped from the storage, not from memory.
  yield* expectWorks(before, { session: oldest })
  const after = start(fake)
  yield* expectGone(after, { session: oldest })
  yield* expectWorks(after, { session: second })
})

const expired = Effect.gen(function* expired() {
  const fake = connectionStorage(STATE)
  const started = yield* Clock.currentTimeMillis
  setSystemTime(started)
  const session = yield* open(start(fake))
  setSystemTime(started + SESSION_TTL_MS - SECOND_MS)
  yield* expectWorks(start(fake), { session })
  setSystemTime(started + SESSION_TTL_MS)
  const after = start(fake)
  yield* expectGone(after, { session })
  yield* open(after)
  expect(fake.entries.get(SESSIONS_KEY)).toHaveLength(ONE)
})

const oversized = Effect.gen(function* oversized() {
  const fake = connectionStorage(STATE)
  const before = start(fake)
  const session = yield* open(before, { name: Str.repeat(LONG_NAME)("x") })
  yield* expectWorks(before, { session })
  expect(fake.writes).toEqual([])
})

const otherScopes = Effect.gen(function* otherScopes() {
  const fake = connectionStorage(STATE)
  const isolate = start(fake)
  const session = yield* open(isolate)
  yield* expectWorks(isolate, { scopes: MORE_SCOPES, session })
  yield* expectWorks(isolate, { session })
  expect((yield* send(isolate, { method: "DELETE", scopes: MORE_SCOPES, session })).status).toBe(NO_CONTENT)
  yield* expectGone(isolate, { scopes: MORE_SCOPES, session })
  yield* expectGone(isolate, { session })
})

const revoked = Effect.gen(function* revoked() {
  const fake = connectionStorage(STATE)
  const isolate = start(fake)
  const session = yield* open(isolate)
  yield* isolate.store.forget()
  expect((yield* send(isolate, { session })).status).toBe(UNAUTHORIZED)
  // A session that was starting while the connection was erased isn't written afterwards.
  const startedAt = yield* Clock.currentTimeMillis
  yield* isolate.store.addSession({ id: session, initialize: "", protocolVersion: PROTOCOL, startedAt })
  expect([...fake.entries.keys()]).toEqual([])
  expect((yield* send(start(fake), { session })).status).toBe(UNAUTHORIZED)
})

/** A server that records what it receives, and knows only the sessions it started. */
const recordingServer = (): {
  readonly server: SessionServer
  readonly initialized: Array<unknown>
  readonly ids: Array<string | null>
} => {
  const initialized: Array<unknown> = []
  const ids: Array<string | null> = []
  const handler = (request: Request): Promise<Response> => {
    const id = request.headers.get(SESSION_HEADER)
    if (id !== null) {
      ids.push(id)
      return Promise.resolve(new Response())
    }
    return request.json().then((message) => {
      initialized.push(message)
      return new Response("{}", { headers: { "mcp-protocol-version": PROTOCOL, [SESSION_HEADER]: `memory-${initialized.length}` } })
    })
  }
  return { ids, initialized, server: { handler, sessions: new Map() } }
}

const concurrent = Effect.gen(function* concurrent() {
  const fake = connectionStorage(STATE)
  const session = yield* open(start(fake))
  const after = start(fake)
  const calls = Arr.replicate(expectWorks(after, { session }), CONCURRENT_CALLS)
  yield* Effect.all(calls, { concurrency: "unbounded" })

  const { ids, initialized, server } = recordingServer()
  const store = new ConnectionStore(fake.storage)
  const serve = Effect.flatMap(requestOf({ session }), (request) => serveSession({ request, server, servers: [server], store }))
  yield* Effect.all(Arr.replicate(serve, CONCURRENT_CALLS), { concurrency: "unbounded" })
  expect(ids).toEqual(Arr.replicate("memory-1", CONCURRENT_CALLS))
  // Started once, with what the client said at first.
  const again = { capabilities: { roots: {} }, clientInfo: CLIENT_INFO, protocolVersion: PROTOCOL }
  expect(initialized).toEqual([{ id: "initialize", jsonrpc: "2.0", method: "initialize", params: again }])
})

const failedStart = Effect.gen(function* failedStart() {
  const fake = connectionStorage(STATE)
  const session = yield* open(start(fake))
  const { server } = recordingServer()
  const broken = { handler: (): Promise<Response> => Promise.reject(new Error("broken")), sessions: server.sessions }
  const store = new ConnectionStore(fake.storage)
  const request = yield* requestOf({ session })
  const failed = yield* Effect.exit(serveSession({ request, server: broken, servers: [broken], store }))
  expect(failed._tag).toBe("Failure")
  const response = yield* serveSession({ request, server, servers: [server], store })
  expect(response.status).toBe(OK)
})

describe("sessions after a restart", () => {
  afterEach(() => {
    setSystemTime()
  })

  test("a session keeps working, for one write when it starts", () => Effect.runPromise(survives))

  test("a session keeps the version the server chose for it", () => Effect.runPromise(negotiated))

  test("a session in a version the server no longer speaks is refused", () => Effect.runPromise(droppedVersion))

  test("an id the connection never issued is refused", () => Effect.runPromise(unknown))

  test("a session the client ended is refused", () => Effect.runPromise(ended))

  test("only the newest sessions are kept", () => Effect.runPromise(capped))

  test("an old session expires, and is erased when the next one starts", () => Effect.runPromise(expired))

  test("a session with a very long introduction isn't stored", () => Effect.runPromise(oversized))

  test("requests at the same time start the session once", () => Effect.runPromise(concurrent))

  test("a failed start is tried again", () => Effect.runPromise(failedStart))

  test("a session follows its connection to another scope set, and ends in both", () => Effect.runPromise(otherScopes))

  test("a revoked connection's sessions are erased", () => Effect.runPromise(revoked))
})
