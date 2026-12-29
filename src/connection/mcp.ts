/**
 * The connection's MCP servers: one per scope set, each with a GraphQL executor
 * that takes its tokens from the connection.
 */
import { Array as Arr, Effect, Option, Order, pipe } from "effect"
import type { AccessTokenResult } from "#src/connection/durable-object.ts"
import type { ConnectionState } from "#src/connection/state.ts"
import type { ConnectionStore } from "#src/connection/storage.ts"
import type { Cooldown } from "#src/hardcover/wait-limit.ts"
import type { ForwardedGrant } from "#src/connection/grant.ts"
import { REVOKED_MESSAGE } from "#src/connection/state.ts"
import type { SessionServer } from "#src/connection/sessions.ts"
import { makeHardcover } from "#src/hardcover/sdk.ts"
import { makeMcpHandler } from "#src/mcp/server.ts"
import { reauthorize } from "#src/mcp/jsonrpc.ts"
import { serveSession } from "#src/connection/sessions.ts"

/** Where the executors send requests, and how they get tokens and learn of the account's rate limits. */
interface ServerOptions {
  readonly graphqlUrl: string
  readonly cooldown: (hcUserId: number) => Cooldown
  readonly accessToken: (rejected?: string) => Promise<AccessTokenResult>
}

/** The servers of one connection. */
class McpServers {
  readonly #options: ServerOptions
  /** A refreshed token can carry fewer scopes than the grant, so there is one server per origin and scope set. */
  readonly #servers = new Map<string, SessionServer>()

  /**
   * Servers for one connection.
   * @param {ServerOptions} options Hardcover's endpoint, the account's cooldown and the connection's token source.
   */
  public constructor(options: ServerOptions) {
    this.#options = options
  }

  /**
   * Serves a `/mcp` request the Worker has authenticated and forwarded.
   * @param {Request} request The forwarded request.
   * @param {ForwardedGrant} grant What the MCP access token grants.
   * @param {ConnectionStore} store The connection's storage.
   * @returns {Effect.Effect<Response>} The MCP response.
   */
  public serve(request: Request, grant: ForwardedGrant, store: ConnectionStore): Effect.Effect<Response> {
    return Effect.gen({ self: this }, function* serveRequest() {
      const state = yield* store.load()
      if (Option.isNone(state)) {
        return reauthorize({ description: REVOKED_MESSAGE, request })
      }
      const server = this.#serverFor(grant, state.value, new URL(request.url).origin)
      return yield* serveSession({ request, server, servers: this.#servers.values(), store })
    })
  }

  /**
   * The server for one origin and scope set, built on first use.
   * @param {ForwardedGrant} grant The grant.
   * @param {ConnectionState} state The connection.
   * @param {string} origin The origin the client reached the server at.
   * @returns {SessionServer} The server.
   */
  #serverFor(grant: ForwardedGrant, state: ConnectionState, origin: string): SessionServer {
    const key = pipe(grant.scopes, Arr.sortBy(Order.String), Arr.prepend(origin), Arr.join(" "))
    return Option.getOrElse(Option.fromNullishOr(this.#servers.get(key)), () => {
      const { accessToken, cooldown, graphqlUrl } = this.#options
      const session = {
        hardcover: makeHardcover({ source: { accessToken, cooldown: cooldown(state.hcUserId), url: graphqlUrl }, userId: state.hcUserId }),
        hcUserId: state.hcUserId,
        librarianRoles: grant.librarianRoles,
        scopes: new Set(grant.scopes),
        supporter: grant.supporter,
        username: state.username,
      }
      const server = { handler: makeMcpHandler({ origin, session }).handler, sessions: new Map() }
      this.#servers.set(key, server)
      return server
    })
  }
}

/**
 * Application module, not a public API.
 * @internal
 */
export { McpServers }
