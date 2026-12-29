/**
 * The MCP handler under test, built once per test file by its runtime: the
 * real Effect MCP server over a session whose Hardcover client is the
 * schema-validating fake.
 */
import { Array as Arr, Context, Effect, Layer, Option, Schema, String as Str, Struct, pipe } from "effect"
import type { GraphQLCall } from "#test/tools-fake.ts"
import { HardcoverClient } from "@hardcover/sdk"
import type { HardcoverClientOptions } from "@hardcover/sdk"
import { ME } from "#test/tools-fixtures.ts"
import { makeFakeHardcover } from "#test/tools-fake.ts"
import { makeMcpHandler } from "#src/mcp/server.ts"
import { CooldownStore } from "#src/connection/cooldown.ts"
import { FakeStorage } from "#test/fake-storage.ts"
import { waitLimited } from "#src/hardcover/wait-limit.ts"

/** A self-hosted deployment's address, so URLs that assume localhost or the hosted server fail the tests. */
const MCP_ORIGIN = "https://mcp.example.test"
const MCP_URL = `${MCP_ORIGIN}/mcp`
const ACCEPT = "application/json, text/event-stream"
const CONTENT_JSON = "application/json"

class ToolHarness extends Context.Service<
  ToolHarness,
  {
    /** Every GraphQL request since the last `clear`, oldest first. */
    readonly calls: Effect.Effect<ReadonlyArray<GraphQLCall>>
    readonly clear: Effect.Effect<void>
    readonly post: (request: Request) => Effect.Effect<Response>
  }
>()("hardcover-oauth-mcp/test/tools-harness/ToolHarness") {}

const JsonText = Schema.fromJsonString(Schema.Unknown)
const GraphQLBody = Schema.Struct({
  query: Schema.String,
  variables: Schema.optionalKey(Schema.JsonObject),
})
const HttpReply = Schema.Struct({
  body: JsonText,
  headers: Schema.Record(Schema.String, Schema.String),
  status: Schema.Finite,
})
const OK = 200

/** An answer Hardcover gives instead of making a change. */
interface Refusal {
  /** How many changes succeed first. */
  readonly after: number
  readonly body: Schema.JsonObject
  readonly headers: Readonly<Record<string, string>>
  readonly status: number
}

/**
 * The SDK sees a GraphQL error body when the fake rejects the document.
 * @param {{ readonly message: string }} error The rejection.
 * @returns {Effect.Effect<typeof HttpReply.Type>} The error response.
 */
const failure = (error: { readonly message: string }): Effect.Effect<typeof HttpReply.Type> =>
  Effect.succeed({ body: { errors: [{ message: error.message }] }, headers: {}, status: OK })

/**
 * The harness for a connection, disposing its handler with the runtime.
 * @param {object} options The connection.
 * @param {Readonly<Record<string, string>>} options.headers What Hardcover sends with every answer, such as its rate limits.
 * @param {Refusal} options.refusal What Hardcover answers changes with from some point on, if it does.
 * @param {ReadonlySet<string>} options.scopes The scopes on the connection.
 * @returns {Layer.Layer<ToolHarness>} The harness layer.
 */
const toolHarness = (options: {
  readonly headers: Readonly<Record<string, string>>
  readonly refusal?: Refusal
  readonly scopes: ReadonlySet<string>
}): Layer.Layer<ToolHarness> =>
  Layer.effect(
    ToolHarness,
    Effect.gen(function* makeHarness() {
      const fake = yield* makeFakeHardcover
      const context = yield* Effect.context()
      const encode = Schema.encodeEffect(HttpReply)
      const transport: HardcoverClientOptions["transport"] = {
        send: (request) =>
          Effect.runPromiseWith(context)(
            Effect.gen(function* answer() {
              const body = yield* Schema.decodeEffect(JsonText)(request.body)
              const decodeBody = Schema.decodeUnknownEffect(GraphQLBody)
              const document = yield* decodeBody(body)
              const kind = Str.trimStart(document.query)
              const sent = { mutation: Str.startsWith("mutation")(kind) }
              const data = yield* fake.graphql(document, sent)
              const calls = yield* fake.calls
              const changes = pipe(
                calls,
                Arr.filter((call) => pipe(call.query, Str.trimStart, Str.startsWith("mutation"))),
              )
              const refusal = pipe(
                Option.fromNullishOr(options.refusal),
                Option.filter(({ after }) => sent.mutation && changes.length > after),
              )
              if (Option.isSome(refusal)) {
                return Struct.pick(refusal.value, ["body", "headers", "status"])
              }
              const reply = { body: { data }, headers: options.headers, status: OK }
              return reply
            }).pipe(Effect.catch(failure), Effect.flatMap(encode)),
          ),
      }
      const cooldown = new CooldownStore(new FakeStorage())
      const limited = waitLimited({ cooldown, transport })
      const client = new HardcoverClient({ endpoint: "https://example.test/graphql", token: "test", ...limited })
      const session = {
        hardcover: { client, userId: ME },
        hcUserId: ME,
        librarianRoles: ["librarian"],
        scopes: options.scopes,
        supporter: true,
        username: "reader",
      }
      const mcp = yield* Effect.acquireRelease(
        Effect.sync(() => makeMcpHandler({ origin: MCP_ORIGIN, session })),
        (handler) => Effect.promise(() => handler.dispose()),
      )
      return { calls: fake.calls, clear: fake.clear, post: (request) => Effect.promise(() => mcp.handler(request)) }
    }),
  )

/**
 * Posts one JSON-RPC message to `/mcp`.
 * @param {object} message The message and any extra headers.
 * @param {unknown} message.body The JSON-RPC message.
 * @param {Readonly<Record<string, string>>} message.headers Headers beyond `accept` and `content-type`.
 * @returns {Effect.Effect<Response, Schema.SchemaError, ToolHarness>} The handler's response.
 */
const post = (message: {
  readonly body: unknown
  readonly headers: Readonly<Record<string, string>>
}): Effect.Effect<Response, Schema.SchemaError, ToolHarness> =>
  Effect.gen(function* postMessage() {
    const body = yield* Schema.encodeEffect(JsonText)(message.body)
    const headers = Struct.assign({ accept: ACCEPT, "content-type": CONTENT_JSON }, message.headers)
    const harness = yield* ToolHarness
    return yield* harness.post(new Request(MCP_URL, { body, headers, method: "POST" }))
  })

/**
 * The GraphQL requests since the last `clearCalls` whose document mentions `fragment`.
 * @param {string} fragment Text the document must contain, such as a root field.
 * @returns {Effect.Effect<ReadonlyArray<GraphQLCall>, never, ToolHarness>} The matching requests, oldest first.
 */
const sent = (fragment: string): Effect.Effect<ReadonlyArray<GraphQLCall>, never, ToolHarness> =>
  Effect.service(ToolHarness).pipe(
    Effect.flatMap((harness) => harness.calls),
    Effect.map(Arr.filter((call) => Str.includes(fragment)(call.query))),
  )

/**
 * The variables of the first GraphQL request since the last `clearCalls` whose document mentions `fragment`.
 * @param {string} fragment Text the document must contain, such as a root field.
 * @returns {Effect.Effect<Option.Option<Schema.JsonObject>, never, ToolHarness>} Its variables, if one was sent.
 */
const firstSent = (fragment: string): Effect.Effect<Option.Option<Schema.JsonObject>, never, ToolHarness> =>
  sent(fragment).pipe(Effect.map((calls) => Option.map(Arr.head(calls), (call) => call.variables)))

const clearCalls: Effect.Effect<void, never, ToolHarness> = ToolHarness.pipe(
  Effect.service,
  Effect.flatMap((harness) => harness.clear),
)

export { MCP_ORIGIN, clearCalls, firstSent, post, sent, toolHarness }
export type { Refusal, ToolHarness }
