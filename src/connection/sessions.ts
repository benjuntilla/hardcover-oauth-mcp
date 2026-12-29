/**
 * Keeps the sessions of MCP clients before 2026-07-28 working after the Durable Object restarts. Effect's server holds
 * sessions only in memory and gives each a random id, so a stored session it doesn't know is started again from its
 * stored `initialize` message, and the client's id then stands for the new one.
 */
import { Array as Arr, Clock, Effect, Exit, Option, Schema } from "effect"
import type { ConnectionStore } from "#src/connection/storage.ts"
import type { McpHandler } from "#src/mcp/server.ts"
import type { StoredSession } from "#src/connection/stored-sessions.ts"
import { unexpired } from "#src/connection/stored-sessions.ts"

const SESSION_HEADER = "mcp-session-id"
const VERSION_HEADER = "mcp-protocol-version"
const METHOD_HEADER = "mcp-method"
const INITIALIZE = "initialize"
const NO_CONTENT = 204
/** A longer `initialize` message isn't stored, which bounds the storage together with the cap on sessions. Real ones are a few hundred characters. */
const MAX_INITIALIZE_LENGTH = 4096

/** One MCP server, and the id each session has in its memory, by the id the client uses. */
interface SessionServer {
  readonly handler: McpHandler["handler"]
  readonly sessions: Map<string, Effect.Effect<string>>
}

/** A `/mcp` request, the server for its scopes, and all the connection's servers. */
interface SessionRequest {
  readonly request: Request
  readonly server: SessionServer
  readonly servers: Iterable<SessionServer>
  readonly store: ConnectionStore
}

/** What a client says about itself when it starts a session. */
const Introduction = Schema.fromJsonString(
  Schema.Struct({ params: Schema.Struct({ capabilities: Schema.JsonObject, clientInfo: Schema.JsonObject }) }),
)
const JsonText = Schema.fromJsonString(Schema.Unknown)

/**
 * The message that starts a session again, with the version the server chose rather than the one the client asked for.
 * @param {string} body The client's `initialize` message.
 * @param {string} protocolVersion The negotiated version.
 * @returns {Option.Option<string>} The message, or none when it is too long to store.
 */
const replayable = (body: string, protocolVersion: string): Option.Option<string> =>
  Schema.decodeOption(Introduction)(body).pipe(
    Option.flatMap(({ params: { capabilities, clientInfo } }) =>
      Schema.encodeOption(JsonText)({
        id: INITIALIZE,
        jsonrpc: "2.0",
        method: INITIALIZE,
        params: { capabilities, clientInfo, protocolVersion },
      }),
    ),
    Option.filter((message) => message.length <= MAX_INITIALIZE_LENGTH),
  )

/**
 * Serves a request without a session id, and stores the session if it starts one.
 * @param {SessionRequest} options The request.
 * @returns {Effect.Effect<Response>} The MCP response.
 */
const serveNew = (options: SessionRequest): Effect.Effect<Response> =>
  Effect.gen(function* startSession() {
    const { request, server, store } = options
    // Clients from 2026-07-28 on name each request's method in a header, and never start a session.
    const method = request.headers.get(METHOD_HEADER) ?? INITIALIZE
    if (method !== INITIALIZE) {
      return yield* Effect.promise(() => server.handler(request))
    }
    const body = yield* Effect.promise(() => request.clone().text())
    const response = yield* Effect.promise(() => server.handler(request))
    const id = response.headers.get(SESSION_HEADER)
    const protocolVersion = response.headers.get(VERSION_HEADER)
    if (id !== null && protocolVersion !== null) {
      const initialize = replayable(body, protocolVersion)
      if (Option.isSome(initialize)) {
        server.sessions.set(id, Effect.succeed(id))
        const startedAt = yield* Clock.currentTimeMillis
        yield* store.addSession({ id, initialize: initialize.value, protocolVersion, startedAt })
      }
    }
    return response
  })

/**
 * Starts a stored session again in a server.
 * @param {SessionServer} server The server.
 * @param {StoredSession} session The stored session.
 * @param {string} url The MCP endpoint's address.
 * @returns {Effect.Effect<string>} Its id in the server's memory. If the server no longer speaks its version, the
 * client's id, which the server refuses.
 */
const startAgain = (server: SessionServer, session: StoredSession, url: string): Effect.Effect<string> =>
  Effect.gen(function* replayInitialize() {
    const headers = { accept: "application/json, text/event-stream", "content-type": "application/json" }
    const message = new Request(url, { body: session.initialize, headers, method: "POST" })
    const response = yield* Effect.promise(() => server.handler(message))
    // The server counts the session as busy until the response has been read.
    yield* Effect.promise(() => response.arrayBuffer())
    const id = response.headers.get(SESSION_HEADER)
    return id !== null && response.headers.get(VERSION_HEADER) === session.protocolVersion ? id : session.id
  })

/**
 * A session's id in the memory of the request's server, which starts a stored session again if it doesn't know it.
 * Concurrent requests share one start.
 * @param {SessionRequest} options The request.
 * @param {string} id The id the client sent.
 * @returns {Effect.Effect<string>} The id in memory, or the client's own id, which the server refuses if it is unknown.
 */
const idInMemory = (options: SessionRequest, id: string): Effect.Effect<string> =>
  Effect.gen(function* findSession() {
    const { request, server, store } = options
    const sessions = yield* store.sessions()
    const now = yield* Clock.currentTimeMillis
    // Looked up after the storage read, during which another request may have started the session.
    const known = server.sessions.get(id)
    if (known !== undefined) {
      return yield* known
    }
    const stored = Arr.findFirst(unexpired({ now, sessions }), (session) => session.id === id)
    if (Option.isNone(stored)) {
      return id
    }
    const start = startAgain(server, stored.value, request.url).pipe(
      Effect.onExit((exit) => Effect.sync(() => Exit.isFailure(exit) && server.sessions.delete(id))),
    )
    const shared = yield* Effect.cached(start)
    server.sessions.set(id, shared)
    return yield* shared
  })

/**
 * Forgets a session the client ended, also in the servers of other scope sets that know it.
 * @param {SessionRequest} options The request that ended it.
 * @param {string} id The id the client sent.
 * @returns {Effect.Effect<void>} Done once it is erased everywhere.
 */
const forgetSession = (options: SessionRequest, id: string): Effect.Effect<void> =>
  Effect.gen(function* endSession() {
    const { request, server, servers, store } = options
    server.sessions.delete(id)
    yield* store.removeSession(id)
    for (const other of servers) {
      const known = other.sessions.get(id)
      if (known !== undefined) {
        const inMemory = yield* known
        const headers = { [SESSION_HEADER]: inMemory }
        yield* Effect.promise(() => other.handler(new Request(request.url, { headers, method: "DELETE" })))
        other.sessions.delete(id)
      }
    }
  })

/**
 * Serves a `/mcp` request, starting its session again first if the server lost it.
 * @param {SessionRequest} options The request.
 * @returns {Effect.Effect<Response>} The MCP response.
 */
const serveSession = (options: SessionRequest): Effect.Effect<Response> =>
  Effect.gen(function* serveInSession() {
    const { request, server } = options
    const id = request.headers.get(SESSION_HEADER)
    if (id === null) {
      return yield* serveNew(options)
    }
    const inMemory = yield* idInMemory(options, id)
    const headers = new Headers(request.headers)
    headers.set(SESSION_HEADER, inMemory)
    const response = yield* Effect.promise(() => server.handler(new Request(request, { headers })))
    if (request.method === "DELETE" && response.status === NO_CONTENT) {
      yield* forgetSession(options, id)
    }
    return response
  })

/**
 * Application module, not a public API.
 * @internal
 */
export { serveSession }
/**
 * Application module, not a public API.
 * @internal
 */
export type { SessionServer }
