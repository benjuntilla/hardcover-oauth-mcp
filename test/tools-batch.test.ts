/** The tools that change several books in one call: what each book's result says, and when they stop. */
import { Array as Arr, Effect, ManagedRuntime, pipe } from "effect"
import type { Schema } from "effect"
import { DUNE_ID, SEQUEL_ID, UNKNOWN_ID } from "#test/tools-fixtures.ts"
import type { Refusal, ToolHarness } from "#test/tools-harness.ts"
import { afterAll, beforeEach, describe, expect, test } from "bun:test"
import { callTool, firstText } from "#test/tools-call.ts"
import { clearCalls, sent, toolHarness } from "#test/tools-harness.ts"
import { SUPPORTED_SCOPES } from "#src/hardcover/scopes.ts"
import type { ToolCallFailed } from "#test/tools-call.ts"

const NEW_ID = 102
const LIST_ID = 3
const MAX_BOOKS = 15
const NO_REQUESTS = 0
const ONE_REQUEST = 1
const ONE_CHANGE = 1
const TWO_CHANGES = 2
const LIMITED = 429
const UNAUTHORIZED = 401
const FORBIDDEN = 403
const TIMED_OUT = 408
const UNAVAILABLE = 503

const scopes = new Set(SUPPORTED_SCOPES)
const runtime = ManagedRuntime.make(toolHarness({ headers: {}, scopes }))

type Scenario = Effect.Effect<void, ToolCallFailed | Schema.SchemaError, ToolHarness>

/**
 * How many requests Hardcover got since the last `clearCalls`.
 * @param {number} lookups The queries expected.
 * @param {number} changes The mutations expected.
 * @returns {Scenario} The check.
 */
const expectRequests = (lookups: number, changes: number): Scenario =>
  Effect.gen(function* expectRequests() {
    const all = yield* sent("")
    const mutations = yield* sent("mutation")
    expect(mutations).toHaveLength(changes)
    expect(all).toHaveLength(lookups + changes)
  })

const removesSeveral = Effect.gen(function* removesSeveral() {
  const result = yield* callTool("hardcover_remove_from_library", { bookIds: [DUNE_ID, SEQUEL_ID] })
  expect(result.structuredContent).toEqual({
    done: [
      { bookId: DUNE_ID, userBookId: 1 },
      { bookId: SEQUEL_ID, userBookId: 2 },
    ],
    failed: [],
    notTried: [],
  })
  const removals = yield* sent("delete_user_book")
  const removed = pipe(
    removals,
    Arr.map((call) => call.variables),
  )
  expect(removed).toEqual([{ id: 1 }, { id: 2 }])
  yield* expectRequests(ONE_REQUEST, TWO_CHANGES)
})

const setsSeveral = Effect.gen(function* setsSeveral() {
  const result = yield* callTool("hardcover_set_status", { bookIds: [DUNE_ID, NEW_ID], status: "paused" })
  expect(result.structuredContent).toMatchObject({
    done: [
      { added: false, bookId: DUNE_ID },
      { added: true, bookId: NEW_ID },
    ],
    failed: [],
    notTried: [],
  })
  const [update] = yield* sent("update_user_book")
  expect(update?.variables).toEqual({ id: 1, object: { status_id: 4 } })
  const [insert] = yield* sent("insert_user_book")
  expect(insert?.variables).toEqual({ object: { book_id: NEW_ID, status_id: 4 } })
  yield* expectRequests(ONE_REQUEST, TWO_CHANGES)
})

const skipsMissing = Effect.gen(function* skipsMissing() {
  const result = yield* callTool("hardcover_remove_from_library", { bookIds: [DUNE_ID, NEW_ID, SEQUEL_ID] })
  expect(result.isError).toBe(false)
  expect(result.structuredContent).toMatchObject({
    done: [{ bookId: DUNE_ID }, { bookId: SEQUEL_ID }],
    failed: [{ bookId: NEW_ID, error: `Book ${NEW_ID} is not in your library.` }],
    notTried: [],
  })
  yield* expectRequests(ONE_REQUEST, TWO_CHANGES)
})

const skipsUnknown = Effect.gen(function* skipsUnknown() {
  const result = yield* callTool("hardcover_add_to_list", { bookIds: [DUNE_ID, UNKNOWN_ID, SEQUEL_ID], listId: LIST_ID })
  expect(result.structuredContent).toEqual({
    done: [
      { bookId: DUNE_ID, listBook: { id: 33 } },
      { bookId: SEQUEL_ID, listBook: { id: 33 } },
    ],
    failed: [{ bookId: UNKNOWN_ID, error: "Hardcover: Book not found" }],
    notTried: [],
  })
})

const writesOnce = Effect.gen(function* writesOnce() {
  yield* callTool("hardcover_remove_from_library", { bookIds: [DUNE_ID, DUNE_ID] })
  yield* expectRequests(ONE_REQUEST, ONE_CHANGE)
  yield* clearCalls
  yield* callTool("hardcover_set_status", { bookIds: [NEW_ID, NEW_ID], editionId: 10, status: "read" })
  yield* expectRequests(ONE_REQUEST, ONE_CHANGE)
  yield* clearCalls
  yield* callTool("hardcover_add_to_list", { bookIds: [DUNE_ID, DUNE_ID], listId: LIST_ID, position: 1 })
  yield* expectRequests(NO_REQUESTS, ONE_CHANGE)
})

const capped = Effect.gen(function* capped() {
  const most = yield* callTool("hardcover_add_to_list", { bookIds: Arr.range(ONE_REQUEST, MAX_BOOKS), listId: LIST_ID })
  expect(most.structuredContent?.done).toHaveLength(MAX_BOOKS)
  yield* clearCalls
  const over = yield* callTool("hardcover_add_to_list", { bookIds: Arr.range(ONE_REQUEST, MAX_BOOKS + ONE_REQUEST), listId: LIST_ID })
  expect(over.isError).toBe(true)
  const none = yield* callTool("hardcover_add_to_list", { bookIds: [], listId: LIST_ID })
  expect(none.isError).toBe(true)
  yield* expectRequests(NO_REQUESTS, NO_REQUESTS)
})

const refusesSingleOptions = Effect.gen(function* refusesSingleOptions() {
  const bookIds = [DUNE_ID, SEQUEL_ID]
  const status = yield* callTool("hardcover_set_status", { bookIds, editionId: 10, status: "read" })
  expect(status.isError).toBe(true)
  expect(firstText(status)).toContain("Pass editionId with one book only. Nothing was changed.")
  const list = yield* callTool("hardcover_add_to_list", { bookIds, editionId: 10, listId: LIST_ID, position: 1 })
  expect(list.isError).toBe(true)
  expect(firstText(list)).toContain("Pass editionId and position with one book only. Nothing was changed.")
  yield* expectRequests(NO_REQUESTS, NO_REQUESTS)
})

const passesSingleOptions = Effect.gen(function* passesSingleOptions() {
  yield* callTool("hardcover_add_to_list", { bookIds: [DUNE_ID], editionId: 10, listId: LIST_ID, position: 1 })
  const [insert] = yield* sent("insert_list_book")
  expect(insert?.variables).toEqual({ object: { book_id: DUNE_ID, edition_id: 10, list_id: LIST_ID, position: 1 } })
})

/** What each batch tool does with several books, against a Hardcover that answers everything. */
const BEHAVIOURS: ReadonlyArray<readonly [string, Scenario]> = [
  ["several books are removed after one lookup", removesSeveral],
  ["several books get a status, and those not in the library are added", setsSeveral],
  ["a book that isn't in the library fails alone", skipsMissing],
  ["a book Hardcover refuses fails alone", skipsUnknown],
  ["a book passed twice is changed once", writesOnce],
  ["too many books, or none, are refused without a request", capped],
  ["an edition or position with several books is refused without a request", refusesSingleOptions],
  ["a single book can have an edition and a position", passesSingleOptions],
]

/** Answers that end a batch, with what the agent is told. */
const STOPS: ReadonlyArray<readonly [string, Omit<Refusal, "after">, string]> = [
  ["a 429", { body: {}, headers: { "retry-after": "20" }, status: LIMITED }, "Wait 20 seconds before calling Hardcover tools again."],
  [
    "the daily limit",
    { body: {}, headers: { ratelimit: '"user";r=9;t=1, "daily";r=0;t=36000' }, status: LIMITED },
    "It resets in about 10 hours. Don't call Hardcover tools until then.",
  ],
  ["a revoked connection", { body: {}, headers: {}, status: UNAUTHORIZED }, "Reconnect the MCP server."],
  [
    "a missing permission",
    { body: { error: "insufficient_scope", scope: "write:library" }, headers: {}, status: FORBIDDEN },
    "This connection lacks permission: write:library.",
  ],
]

/**
 * Runs a scenario against a Hardcover that refuses changes from some point on.
 * @param {Refusal} refusal The answer, and how many changes succeed first.
 * @param {Scenario} scenario The scenario.
 * @returns {Promise<void>} Done once it has passed.
 */
const against = (refusal: Refusal, scenario: Scenario): Promise<void> =>
  Effect.runPromise(
    Effect.acquireUseRelease(
      Effect.sync(() => ManagedRuntime.make(toolHarness({ headers: {}, refusal, scopes }))),
      (refusing) => Effect.promise(() => refusing.runPromise(scenario)),
      (refusing) => Effect.promise(() => refusing.dispose()),
    ),
  )

const stopsMidway = (advice: string): Scenario =>
  Effect.gen(function* stopsMidway() {
    const bookIds = [DUNE_ID, SEQUEL_ID, NEW_ID, UNKNOWN_ID]
    const result = yield* callTool("hardcover_set_status", { bookIds, status: "read" })
    expect(result.isError).toBe(false)
    expect(result.structuredContent).toMatchObject({
      done: [{ bookId: DUNE_ID }],
      failed: [{ bookId: SEQUEL_ID, error: expect.stringContaining(advice) }],
      notTried: [NEW_ID, UNKNOWN_ID],
    })
    yield* expectRequests(ONE_REQUEST, TWO_CHANGES)
  })

const failsWhole = (advice: string): Scenario =>
  Effect.gen(function* failsWhole() {
    const result = yield* callTool("hardcover_remove_from_library", { bookIds: [DUNE_ID, SEQUEL_ID] })
    expect(result.isError).toBe(true)
    expect(firstText(result)).toContain(advice)
    yield* expectRequests(ONE_REQUEST, ONE_CHANGE)
  })

/** The first book's failure may matter, such as a change that may have been applied, so the refusal must not hide it. */
const keepsEarlierFailure = Effect.gen(function* keepsEarlierFailure() {
  const result = yield* callTool("hardcover_remove_from_library", { bookIds: [NEW_ID, DUNE_ID, SEQUEL_ID] })
  expect(result.structuredContent).toMatchObject({ done: [], failed: [{ bookId: NEW_ID }, { bookId: DUNE_ID }], notTried: [SEQUEL_ID] })
})

describe("several books in one call", () => {
  beforeEach(() => runtime.runPromise(clearCalls))

  afterAll(() => runtime.dispose())

  test.each(BEHAVIOURS)("%s", (_description, behaviour) => runtime.runPromise(behaviour))

  test.each(STOPS)("%s midway stops the rest and keeps the results so far", (_name, answer, advice) =>
    against({ ...answer, after: ONE_CHANGE }, stopsMidway(advice)),
  )
  test.each(STOPS)("%s before any change fails the call", (_name, answer, advice) =>
    against({ ...answer, after: NO_REQUESTS }, failsWhole(advice)),
  )
  test("a refusal doesn't hide an earlier book's failure", () =>
    against({ after: NO_REQUESTS, body: {}, headers: {}, status: UNAUTHORIZED }, keepsEarlierFailure))
  test("a timeout stops the rest", () => against({ after: ONE_CHANGE, body: {}, headers: {}, status: TIMED_OUT }, stopsMidway("HTTP 408")))
  test("a server error stops the rest", () =>
    against({ after: ONE_CHANGE, body: {}, headers: {}, status: UNAVAILABLE }, stopsMidway("HTTP 503")))
})
