/** How long a tool call waits for Hardcover's rate limit, against a scripted transport. */
import { HardcoverClient, RateLimitError } from "@hardcover/sdk"
import { WaitBudget, waitLimited } from "#src/hardcover/wait-limit.ts"
import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import type { HttpResponse } from "@hardcover/sdk"
import { sdk } from "#src/hardcover/sdk.ts"

const QUERY = "query Me { me { id } }"
const MUTATION = "mutation Remove { delete_list(id: 1) { success } }"
const SHORT_WAIT_MS = 6000
const LONG_WAIT_MS = 20_000
const OK = 200
const TOO_MANY_REQUESTS = 429
const ONE_REQUEST = 1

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
 * @returns {Scripted} The client, and how many requests it has sent.
 */
const scripted = (response: HttpResponse): Scripted => {
  const requests: Array<string> = []
  const transport = {
    send: (request: Readonly<{ body: string }>): Promise<HttpResponse> => {
      requests.push(request.body)
      return Promise.resolve(response)
    },
  }
  const client = new HardcoverClient({ endpoint: "https://example.test/graphql", token: "test", ...waitLimited(transport) })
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
  waits.spend(SHORT_WAIT_MS)
  expect(() => {
    waits.spend(SHORT_WAIT_MS)
  }).toThrow(RateLimitError)
})

const changeLiftsLimit = Effect.gen(function* changeLiftsLimit() {
  const waits = new WaitBudget()
  yield* sdk({ attempt: () => scripted(answered).client.graphql(MUTATION), waits })
  expect(() => {
    waits.spend(LONG_WAIT_MS)
  }).not.toThrow()
})

const readKeepsLimit = Effect.gen(function* readKeepsLimit() {
  const waits = new WaitBudget()
  yield* sdk({ attempt: () => scripted(answered).client.graphql(QUERY), waits })
  expect(() => {
    waits.spend(LONG_WAIT_MS)
  }).toThrow(RateLimitError)
})

describe("rate limit waits", () => {
  test("a call that would wait too long fails at once with the time to wait", () => Effect.runPromise(failsAtOnce))
  test("waits add up over a call", () => Effect.runPromise(waitsAddUp))
  test("a call that has changed something waits as long as it needs", () => Effect.runPromise(changeLiftsLimit))
  test("reading does not lift the limit", () => Effect.runPromise(readKeepsLimit))
})
