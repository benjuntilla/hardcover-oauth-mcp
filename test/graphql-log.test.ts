/** The log line for each generic GraphQL call: what it holds, and that nothing the caller wrote reaches a log. */
import { Array as Arr, Effect, Exit, ManagedRuntime, Option, Record as Rec, String as Str, Struct, pipe } from "effect"
import { afterAll, afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test"
import type { Schema } from "effect"
import type { ToolCallFailed } from "#test/tools-call.ts"
import type { ToolHarness } from "#test/tools-harness.ts"
import { SUPPORTED_SCOPES } from "#src/hardcover/scopes.ts"
import { callTool } from "#test/tools-call.ts"
import { logCall } from "#src/mcp/tools/generic-log.ts"
import { toolHarness } from "#test/tools-harness.ts"

const EVENT = "generic_graphql_call"
const ONE_LINE = 1
const LOG_METHODS = ["debug", "error", "info", "log", "trace", "warn"] as const

const runtime = ManagedRuntime.make(toolHarness({ headers: {}, scopes: new Set(SUPPORTED_SCOPES) }))
const readOnly = ManagedRuntime.make(toolHarness({ headers: {}, scopes: new Set(["read:catalog"]) }))

const spies = pipe(
  LOG_METHODS,
  Arr.map((method) => spyOn(console, method)),
)

/** Everything written to the console since the test began, one entry per line. */
const logged = (): ReadonlyArray<unknown> =>
  pipe(
    spies,
    Arr.flatMap((spy) => spy.mock.calls),
    Arr.flatten,
  )

type Called = Effect.Effect<void, ToolCallFailed | Schema.SchemaError, ToolHarness>

/** Calls a tool and checks that it logged exactly this one line. */
const logsLine = (tool: string, args: Schema.JsonObject, line: Schema.JsonObject): Called =>
  Effect.gen(function* callAndCompare() {
    yield* callTool(tool, args)
    expect(logged()).toEqual([Struct.assign(line, { event: EVENT, tool })])
  })

/** Every place a caller can put text of their own. */
const SECRET_PARTS = {
  arguments: 'query secretOperation { secretAlias: books(where: {title: {_eq: "secretArgument"}}) { secretNested: id } }',
  comment: "# secretComment\nquery secretOperation { secretAlias: me { id } }",
  directive: 'query secretOperation { me @secretDirective(secretName: "secretValue") { id } }',
  fragment: "query secretOperation { ...secretFragment } fragment secretFragment on query_root { secretAlias: me { id } }",
  introspection: "query secretOperation { __secretMeta me { id } }",
  madeUpField: 'query secretOperation { secretField(secretName: "secretArgument") { id } me { id } }',
  nestedField: "query secretOperation { me { secretField } }",
  syntax: "query secretOperation { me { id } secretField(",
  twoOperations: "query secretOperation { me { id } } query secretOther { me { id } }",
  variable: "query secretOperation($secretVariable: String!) { books(where: {title: {_eq: $secretVariable}}) { id } }",
  wrongKind: 'mutation secretOperation { secretAlias: insert_list(object: {name: "secretArgument"}) { id } }',
} as const

const leaksNothing = (query: string): Called =>
  Effect.gen(function* callWithSecrets() {
    yield* callTool("hardcover_query", { operationName: "secretOperation", query, variables: { secretVariable: "secretValue" } })
    const lines = logged()
    expect(lines).toHaveLength(ONE_LINE)
    expect(pipe(Bun.inspect(lines), Str.toLowerCase)).not.toContain("secret")
  })

const survivesBrokenLogger = Effect.gen(function* survivesBrokenLogger() {
  const result = yield* callTool("hardcover_query", { query: "{ books_by_pk(id: 100) { id title } }" })
  expect(result.isError).toBe(false)
})

describe("generic GraphQL call log", () => {
  beforeEach(() => {
    for (const spy of spies) {
      spy.mockReset()
      spy.mockReturnValue(undefined)
    }
  })

  afterEach(() => {
    for (const spy of spies) {
      spy.mockReset()
    }
  })

  afterAll(() => {
    for (const spy of spies) {
      spy.mockRestore()
    }
    return Promise.all([runtime.dispose(), readOnly.dispose()])
  })

  test("a query logs its root fields once each, by their real names", () =>
    runtime.runPromise(
      logsLine(
        "hardcover_query",
        { query: "query Mine { mine: me { id } first: books_by_pk(id: 100) { id } second: books_by_pk(id: 101) { id } }" },
        { operation: "query", outcome: "ok", rootFields: "books_by_pk,me", unknownField: false },
      ),
    ))

  test("a mutation", () =>
    runtime.runPromise(
      logsLine(
        "hardcover_mutate",
        { query: "mutation($id: Int!) { update_goal_progress(id: $id) { id errors } }", variables: { id: 4 } },
        { operation: "mutation", outcome: "ok", rootFields: "update_goal_progress", unknownField: false },
      ),
    ))

  test("a document rejected before it is sent, with a made-up field and one named like an object method", () =>
    runtime.runPromise(
      logsLine(
        "hardcover_query",
        { query: "{ me { id } bookz { id } constructor { id } }" },
        { operation: "query", outcome: "invalid", rootFields: "me", unknownField: true },
      ),
    ))

  test("a document sent to the wrong tool", () =>
    runtime.runPromise(
      logsLine(
        "hardcover_query",
        { query: "mutation { delete_goal(id: 4) { id } }" },
        { operation: "mutation", outcome: "invalid", rootFields: "delete_goal", unknownField: false },
      ),
    ))

  test("a document that doesn't parse", () =>
    runtime.runPromise(
      logsLine(
        "hardcover_delete",
        { query: "mutation { delete_goal(" },
        { operation: "unknown", outcome: "invalid", rootFields: "", unknownField: false },
      ),
    ))

  test("a document Hardcover refuses", () =>
    runtime.runPromise(
      logsLine(
        "hardcover_query",
        { query: "{ books_by_pk(id: 100) { no_such_field } }" },
        { operation: "query", outcome: "invalid", rootFields: "books_by_pk", unknownField: false },
      ),
    ))

  test("a document the connection's permissions don't allow", () =>
    readOnly.runPromise(
      logsLine(
        "hardcover_query",
        { query: "{ goals { id } }" },
        { operation: "query", outcome: "forbidden", rootFields: "goals", unknownField: false },
      ),
    ))

  test.each([
    ["a defect", Exit.die("secret")],
    ["an interrupted call", Exit.interrupt()],
  ])("%s logs as failed", (_description, exit) => {
    Effect.runSync(logCall({ exit, shape: Option.none(), tool: "hardcover_query" }))
    expect(logged()).toEqual([
      { event: EVENT, operation: "unknown", outcome: "failed", rootFields: "", tool: "hardcover_query", unknownField: false },
    ])
  })

  test("dedicated tools log nothing", () =>
    runtime.runPromise(
      Effect.gen(function* callDedicated() {
        yield* callTool("hardcover_trending_books", { period: "week" })
        expect(logged()).toEqual([])
      }),
    ))

  test.each(Rec.toEntries(SECRET_PARTS))("nothing the caller wrote is logged: %s", (_part, query) =>
    runtime.runPromise(leaksNothing(query)),
  )

  test("a logger that throws doesn't fail the call", () => {
    for (const spy of spies) {
      spy.mockImplementation(() => {
        throw new Error("the console is broken")
      })
    }
    return runtime.runPromise(survivesBrokenLogger)
  })
})
