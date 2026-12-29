/**
 * The connection's MCP servers: one per scope set, each with a GraphQL executor
 * that takes its tokens from the connection.
 */
import { Array as Arr, Effect, Option, Order, pipe } from "effect"
import type { AccessTokenResult } from "#src/connection/durable-object.ts"
import type { ConnectionState } from "#src/connection/state.ts"
import type { ConnectionStore } from "#src/connection/storage.ts"
import type { Env } from "#src/env.ts"
import type { ForwardedGrant } from "#src/connection/grant.ts"
import type { McpHandler } from "#src/mcp/server.ts"
import { REVOKED_MESSAGE } from "#src/connection/state.ts"
import { Refusal } from "#src/hardcover/wait-limit.ts"
import { accountCooldown } from "#src/connection/account.ts"
import { makeHardcover } from "#src/hardcover/sdk.ts"
import { makeMcpHandler } from "#src/mcp/server.ts"
import { reauthorize } from "#src/mcp/jsonrpc.ts"

/** The Worker bindings, and how the executors get tokens. */
interface ServerOptions {
  readonly env: Env
  readonly accessToken: (rejected?: string) => Promise<AccessTokenResult>
}

/** The servers of one connection. */
class McpServers {
  readonly #options: ServerOptions
  /** A refreshed token can carry fewer scopes than the grant, so there is one server per origin and scope set. */
  readonly #servers = new Map<string, McpHandler>()
  /** The servers share it, so a 429 one of them gets stops them all, even while the account's cooldown can't be reached. */
  #refusal: Option.Option<Refusal> = Option.none()

  /**
   * Servers for one connection.
   * @param {ServerOptions} options The Worker bindings and the connection's token source.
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
      return yield* Effect.promise(() => server.handler(request))
    })
  }

  /**
   * The server for one origin and scope set, built on first use.
   * @param {ForwardedGrant} grant The grant.
   * @param {ConnectionState} state The connection.
   * @param {string} origin The origin the client reached the server at.
   * @returns {McpHandler} The server.
   */
  #serverFor(grant: ForwardedGrant, state: ConnectionState, origin: string): McpHandler {
    const key = pipe(grant.scopes, Arr.sortBy(Order.String), Arr.prepend(origin), Arr.join(" "))
    return Option.getOrElse(Option.fromNullishOr(this.#servers.get(key)), () => {
      const { accessToken, env } = this.#options
      const refusal = Option.getOrElse(this.#refusal, () => new Refusal(accountCooldown({ env, hcUserId: state.hcUserId })))
      this.#refusal = Option.some(refusal)
      const session = {
        hardcover: makeHardcover({ source: { accessToken, refusal, url: env.HARDCOVER_GRAPHQL_URL }, userId: state.hcUserId }),
        hcUserId: state.hcUserId,
        librarianRoles: grant.librarianRoles,
        scopes: new Set(grant.scopes),
        supporter: grant.supporter,
        username: state.username,
      }
      const server = makeMcpHandler({ origin, session })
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
