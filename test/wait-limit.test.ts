/** How long a tool call waits for Hardcover's rate limit, against a scripted transport. */
import { HardcoverClient, RateLimitError } from "@hardcover/sdk"
import { WaitBudget, waitLimited } from "#src/hardcover/wait-limit.ts"
import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import type { Cooldown } from "#src/hardcover/wait-limit.ts"
import { CooldownStore } from "#src/connection/cooldown.ts"
import { Effect, Struct } from "effect"
import { FakeStorage } from "#test/fake-storage.ts"
import type { HttpResponse } from "@hardcover/sdk"
import { sdk } from "#src/hardcover/sdk.ts"

const QUERY = "query Me { me { id } }"
const MUTATION = "mutation Remove { delete_list(id: 1) { success } }"
const SHORT_WAIT_MS = 6000
const LONG_WAIT_MS = 20_000
const DAY_LIMIT_MS = 36_000_000
const OK = 200
const TOO_MANY_REQUESTS = 429
const NO_REQUESTS = 0
const ONE_REQUEST = 1
const TWO_REQUESTS = 2
const MS_PER_SECOND = 1000
const START = 1_000_000

const answered: HttpResponse = { body: '{"data":{"me":[]}}', headers: {}, status: OK }

/** Hardcover's answer when the burst limit is spent for another 20 seconds. */
const refused: HttpResponse = { body: '{"error":"Too many requests"}', headers: { "retry-after": "20" }, status: TOO_MANY_REQUESTS }

interface Scripted {
  readonly client: HardcoverClient
  readonly sent: () => number
}

/**
 * A client whose transport always gives the same answer.
 * @param {HttpResponse} response The answer.
 * @param {Cooldown} cooldown The block it shares with the account's other connections.
 * @returns {Scripted} The client, and how many requests it has sent.
 */
const scripted = (response: HttpResponse, cooldown: Cooldown = new CooldownStore(new FakeStorage())): Scripted => {
  const requests: Array<string> = []
  const transport = {
    send: (request: Readonly<{ body: string }>): Promise<HttpResponse> => {
      requests.push(request.body)
      return Promise.resolve(response)
    },
  }
  const client = new HardcoverClient({ endpoint: "https://example.test/graphql", token: "test", ...waitLimited({ cooldown, transport }) })
  return { client, sent: () => requests.length }
}

const failsAtOnce = Effect.gen(function* failsAtOnce() {
  const { client, sent } = scripted(refused)
  const error = yield* sdk({ attempt: () => client.graphql(QUERY), waits: new WaitBudget() }).pipe(Effect.asVoid, Effect.flip)
  expect(error.kind).toBe("rate_limited")
  expect(error.message).toContain("Wait 20 seconds")
  expect(sent()).toBe(ONE_REQUEST)
})

const waitsAddUp = Effect.sync(() => {
  const waits = new WaitBudget()
  waits.spend({ ms: SHORT_WAIT_MS, window: "burst" })
  expect(() => {
    waits.spend({ ms: SHORT_WAIT_MS, window: "burst" })
  }).toThrow(RateLimitError)
})

const changeLiftsLimit = Effect.gen(function* changeLiftsLimit() {
  const waits = new WaitBudget()
  yield* sdk({ attempt: () => scripted(answered).client.graphql(MUTATION), waits })
  expect(() => {
    waits.spend({ ms: LONG_WAIT_MS, window: "burst" })
  }).not.toThrow()
})

const separateChangesKeepLimit = Effect.gen(function* separateChangesKeepLimit() {
  const waits = new WaitBudget()
  waits.keepLimit()
  yield* sdk({ attempt: () => scripted(answered).client.graphql(MUTATION), waits })
  expect(() => {
    waits.spend({ ms: LONG_WAIT_MS, window: "burst" })
  }).toThrow(RateLimitError)
})

const changeKeepsDailyLimit = Effect.gen(function* changeKeepsDailyLimit() {
  const waits = new WaitBudget()
  yield* sdk({ attempt: () => scripted(answered).client.graphql(MUTATION), waits })
  expect(() => {
    waits.spend({ ms: LONG_WAIT_MS, window: "daily" })
  }).toThrow(RateLimitError)
})

const readKeepsLimit = Effect.gen(function* readKeepsLimit() {
  const waits = new WaitBudget()
  yield* sdk({ attempt: () => scripted(answered).client.graphql(QUERY), waits })
  expect(() => {
    waits.spend({ ms: LONG_WAIT_MS, window: "burst" })
  }).toThrow(RateLimitError)
})

/** Each 429's headers, what the agent is told, and the seconds until the limit resets. */
const REFUSALS: ReadonlyArray<readonly [string, Readonly<Record<string, string>>, string, number]> = [
  [
    "the daily limit",
    { ratelimit: '"user";r=9;t=1, "daily";r=0;t=36000' },
    "It resets in about 10 hours. Don't call Hardcover tools until then.",
    36_000,
  ],
  ["a 429 with only Retry-After", { "retry-after": "45" }, "Wait 45 seconds before calling", 45],
  ["a 429 that asks for minutes", { "retry-after": "290" }, "Wait about 5 minutes before calling", 290],
]

/**
 * After a 429, later calls fail without a request until the limit resets.
 * @param {Readonly<Record<string, string>>} headers The 429's headers.
 * @param {string} advice What the agent is told.
 * @param {number} seconds The seconds until it resets.
 * @returns {Effect.Effect<void>} The test.
 */
const holdsBack = (headers: Readonly<Record<string, string>>, advice: string, seconds: number): Effect.Effect<void> =>
  Effect.gen(function* holdsBack() {
    setSystemTime(START)
    const { client, sent } = scripted({ body: "{}", headers, status: TOO_MANY_REQUESTS })
    const ask = sdk({ attempt: () => client.graphql(QUERY), waits: new WaitBudget() }).pipe(Effect.asVoid, Effect.flip, Effect.orDie)
    yield* ask
    const during = yield* ask
    expect(during.message).toContain(advice)
    expect(sent()).toBe(ONE_REQUEST)
    setSystemTime(START + seconds * MS_PER_SECOND)
    yield* ask
    expect(sent()).toBe(TWO_REQUESTS)
  })

/**
 * The error a client's next tool call fails with.
 * @param {HardcoverClient} client The client.
 * @returns {Effect.Effect<string>} Its message.
 */
const refusal = (client: HardcoverClient): Effect.Effect<string> =>
  sdk({ attempt: () => client.graphql(QUERY), waits: new WaitBudget() }).pipe(
    Effect.asVoid,
    Effect.flip,
    Effect.orDie,
    Effect.map((error) => error.message),
  )

const stopsOthers = Effect.gen(function* stopsOthers() {
  setSystemTime(START)
  const account = new CooldownStore(new FakeStorage())
  const limited = scripted(refused, account)
  const other = scripted(answered, account)
  yield* refusal(limited.client)
  const message = yield* refusal(other.client)
  expect(message).toContain("Wait 20 seconds")
  expect(other.sent()).toBe(NO_REQUESTS)

  setSystemTime(START + LONG_WAIT_MS)
  yield* sdk({ attempt: () => other.client.graphql(QUERY), waits: new WaitBudget() })
  expect(other.sent()).toBe(ONE_REQUEST)
})

const broken = (): Effect.Effect<never> => Effect.die("no cooldown")

const keepsOwn = Effect.gen(function* keepsOwn() {
  const { client, sent } = scripted(refused, { current: broken, record: broken })
  yield* refusal(client)
  const message = yield* refusal(client)
  expect(message).toContain("Wait 20 seconds")
  expect(sent()).toBe(ONE_REQUEST)
})

/** Hardcover's answer to a request that used up the burst limit for a minute. */
const spent: HttpResponse = Struct.assign(answered, { headers: { ratelimit: '"user";r=0;t=60, "daily";r=9;t=36000' } })

const blockBeforePacing = Effect.gen(function* blockBeforePacing() {
  setSystemTime(START)
  const account = new CooldownStore(new FakeStorage())
  const { client, sent } = scripted(spent, account)
  yield* sdk({ attempt: () => client.graphql(QUERY), waits: new WaitBudget() })
  const paced = yield* refusal(client)
  expect(paced).toContain("Wait 60 seconds")
  yield* account.record({ until: START + DAY_LIMIT_MS, window: "daily" })
  const blocked = yield* refusal(client)
  expect(blocked).toContain("It resets in about 10 hours.")
  expect(sent()).toBe(ONE_REQUEST)
})

describe("rate limit waits", () => {
  afterEach(() => {
    setSystemTime()
  })

  test.each(REFUSALS)("%s holds later requests back until it resets", (_name, headers, advice, seconds) =>
    Effect.runPromise(holdsBack(headers, advice, seconds)),
  )
  test("a 429 stops the account's other connections, without a request, until it resets", () => Effect.runPromise(stopsOthers))
  test("the account's daily block is reported before a client's own shorter wait", () => Effect.runPromise(blockBeforePacing))
  test("a connection keeps its own block when the account's can't be reached", () => Effect.runPromise(keepsOwn))
  test("a change doesn't make a call wait out the daily limit", () => Effect.runPromise(changeKeepsDailyLimit))
  test("a call that would wait too long fails at once with the time to wait", () => Effect.runPromise(failsAtOnce))
  test("waits add up over a call", () => Effect.runPromise(waitsAddUp))
  test("a call that has changed something waits as long as it needs", () => Effect.runPromise(changeLiftsLimit))
  test("a call that can stop between its changes doesn't wait longer after one", () => Effect.runPromise(separateChangesKeepLimit))
  test("reading does not lift the limit", () => Effect.runPromise(readKeepsLimit))
})
