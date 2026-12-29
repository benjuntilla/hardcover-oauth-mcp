/**
 * The MCP server itself: Effect's Streamable HTTP server with the Hardcover
 * toolkit, speaking the sessionless 2026-07-28 revision and the sessionful
 * 2025 revisions. Each `HardcoverConnection` Durable Object runs one for its
 * connection, so 2025 sessions live in that object's memory.
 */
import { Array as Arr, Effect, ErrorReporter, Layer, Logger, Option, Predicate, Record as Rec, Scheduler, Struct, pipe } from "effect"
import { HardcoverToolkit, HardcoverToolkitLive } from "#src/mcp/toolkit.ts"
import { HttpRouter, HttpServer } from "effect/http"
import { McpProtocol, McpSchema, McpServer, Toolkit } from "effect/ai"
import type { ConnectionSession } from "#src/mcp/session.ts"
import { Session } from "#src/mcp/session.ts"
import { WaitBudget } from "#src/hardcover/wait-limit.ts"
import type { ToolPolicy } from "#src/mcp/define.ts"
import { toolPolicy } from "#src/mcp/define.ts"
import { version } from "#root/package.json"

const INSTRUCTIONS = [
  "Tools for the user's Hardcover.app account: their library, reading progress, reviews, journal, lists, goals,",
  "and the book catalog. Call hardcover_me first to learn the user's id, Supporter status, and librarian roles.",
  "Status ids: 1 Want to Read, 2 Currently Reading, 3 Read, 4 Paused, 5 Did Not Finish.",
  "Prefer the specific tools; for anything they don't cover, use hardcover_find_operations and hardcover_describe_type",
  "to look up the GraphQL schema, then hardcover_query, hardcover_mutate, or hardcover_delete.",
  "Hardcover limits each account's requests per minute and per day, shared by all the user's apps, and every top-level GraphQL",
  "field counts as one. Before a large job, check requestsLeftToday in hardcover_me and tell the user if it may not be enough.",
  "When a tool says a limit is used up, stop and wait as long as it says.",
  "Tools whose title says (Supporter) need a paid Hardcover membership; (Librarian) needs a librarian role.",
] as const

const SERVER_INFO = {
  instructions: pipe(INSTRUCTIONS, Arr.join(" ")),
  name: "hardcover",
  title: "Hardcover",
  version,
  websiteUrl: "https://hardcover.benjuntilla.com",
} as const

/**
 * The server's icons, served from site/public on the server's own origin: a bold
 * outline that stays legible at small sizes, and the full line drawing.
 * @param {string} origin The origin the client reached the server at.
 * @returns {ReadonlyArray<McpSchema.Icon>} The icons.
 */
const icons = (origin: string): ReadonlyArray<McpSchema.Icon> => [
  McpSchema.Icon.make({ mimeType: "image/png", sizes: ["48x48"], src: `${origin}/icon-48.png` }),
  McpSchema.Icon.make({ mimeType: "image/png", sizes: ["512x512"], src: `${origin}/icon-512.png` }),
]

const PROTOCOLS: Arr.NonEmptyReadonlyArray<McpProtocol.ProtocolAdapter> = [
  McpProtocol.v2026_07_28,
  McpProtocol.v2025_11_25,
  McpProtocol.v2025_06_18,
  McpProtocol.v2025_03_26,
]

/** Scope requirements per tool name, for step-up challenges and per-connection tool lists. */
const TOOL_POLICIES: ReadonlyMap<string, ToolPolicy> = new Map(
  pipe(
    Rec.values(HardcoverToolkit.tools),
    Arr.flatMap((tool) => Option.match(toolPolicy(tool), { onNone: () => [], onSome: (policy) => [[tool.name, policy] as const] })),
  ),
)

/**
 * Whether a connection with `granted` scopes can use a tool.
 * @param {object} options The tool and the connection.
 * @param {ToolPolicy} options.policy The tool's policy.
 * @param {ReadonlySet<string>} options.granted The connection's scopes.
 * @returns {boolean} Whether the tool is usable.
 */
const toolAllowed = (options: { readonly policy: ToolPolicy; readonly granted: ReadonlySet<string> }): boolean =>
  pipe(
    options.policy.scopes,
    Arr.every((scope) => options.granted.has(scope)),
  ) &&
  Option.match(options.policy.anyOf, {
    onNone: () => true,
    onSome: (anyOf) =>
      pipe(
        anyOf,
        Arr.some((scope) => options.granted.has(scope)),
      ),
  })

/**
 * Defects (bugs, Hardcover responses the code doesn't understand) are the only
 * failures reported, so they show up in Workers Issues. Expected failures reach
 * the agent as tool errors instead, and calling a method the server doesn't have
 * is the client's mistake. The message and stack carry no request data.
 *
 * There are no loggers, because Effect would log each defect a second time with its whole cause. The one other
 * line this server writes, about generic GraphQL calls, goes straight to the console (`generic-log.ts`).
 */
const ReportDefects = Layer.mergeAll(
  ErrorReporter.layer([
    ErrorReporter.make(({ error }) => {
      if (!Predicate.hasProperty(error, "code") || error.code !== McpSchema.METHOD_NOT_FOUND_ERROR_CODE) {
        Effect.runFork(Effect.logError("[hardcover-oauth-mcp] defect:", error))
      }
    }),
  ]),
  Logger.layer([]),
)

/** The server fiber outlives the request that started it, so it must not schedule through that request's timers. */
const SyncScheduler = Layer.succeed(Scheduler.Scheduler, new Scheduler.MixedScheduler("sync"))

/**
 * How long clients may reuse the discovery result and the tool list. Both change only with a deploy or when the user
 * reconnects with other scopes, so this is how long a client may miss that. A call the scopes don't allow is refused either way.
 */
const LIST_CACHE = { cacheScope: "private", ttl: "5 minutes" } as const

/**
 * A fetch handler serving `/mcp` for one connection. Only the tools its scopes
 * allow are registered, so `tools/list` shows exactly what it can call.
 * @param {object} options The connection and where the client reached it.
 * @param {ConnectionSession} options.session The connection.
 * @param {string} options.origin The origin the client reached the server at, for icon URLs.
 * @returns {ReturnType<typeof HttpRouter.toWebHandler>} The handler.
 */
const makeMcpHandler = (options: {
  readonly session: ConnectionSession
  readonly origin: string
}): { readonly handler: (request: Request) => Promise<Response>; readonly dispose: () => Promise<void> } => {
  const { origin, session } = options
  const serverIcons = icons(origin)
  const tools = pipe(
    Rec.values(HardcoverToolkit.tools),
    Arr.filter((tool) =>
      Option.match(Option.fromNullishOr(TOOL_POLICIES.get(tool.name)), {
        onNone: () => true,
        onSome: (policy) => toolAllowed({ granted: session.scopes, policy }),
      }),
    ),
  )
  // Tools read the connection per request, so it comes from middleware rather than a layer. Each request gets its own wait budget.
  const withSession = McpServer.middleware<{ provides: Session }>()((handler) =>
    Effect.suspend(() => Effect.provideService(handler, Session, Struct.assign(session, { waits: new WaitBudget() }))),
  )
  // The handlers layer covers every tool; registration only looks up the ones in this toolkit.
  const toolkit = Toolkit.make(...tools)
  const app = McpServer.toolkit(toolkit).pipe(
    Layer.provide(withSession.layer),
    Layer.provideMerge(HardcoverToolkitLive),
    Layer.provideMerge(
      McpServer.layerHttp({
        allowSessionTermination: true,
        // A connection's tool list never changes, and a client listening for changes would keep its Durable Object
        // running the whole time.
        allowSubscriptions: false,
        cacheHints: { discover: LIST_CACHE, tools: LIST_CACHE },
        icons: serverIcons,
        instructions: SERVER_INFO.instructions,
        name: SERVER_INFO.name,
        path: "/mcp",
        protocols: PROTOCOLS,
        version: SERVER_INFO.version,
        websiteUrl: SERVER_INFO.websiteUrl,
      }),
    ),
    Layer.provide(HttpServer.layerServices),
    Layer.provide(ReportDefects),
    Layer.provideMerge(SyncScheduler),
  )
  return HttpRouter.toWebHandler(app, { disableLogger: true })
}

type McpHandler = ReturnType<typeof makeMcpHandler>

/**
 * Application module, not a public API.
 * @internal
 */
export { TOOL_POLICIES, makeMcpHandler, toolAllowed }
/**
 * Application module, not a public API.
 * @internal
 */
export type { McpHandler }
