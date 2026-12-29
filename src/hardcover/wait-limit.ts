/**
 * How long one tool call may wait for Hardcover's rate limit.
 *
 * The SDK holds a request back until the account has room for it, however long that takes, and the MCP client only sees
 * a call that hangs. Past `MAX_WAIT_MS` the call fails with the time to wait instead, so the client can retry or do
 * something else. The refused request was never sent, or Hardcover answered it with a 429, so retrying is safe.
 *
 * Once a call has changed something it may wait as long as it needs. A change made of several requests, such as
 * reordering a list, would otherwise be left half done.
 */
import { Duration, Effect, Option, Schema, String as Str, pipe } from "effect"
import { AsyncLocalStorage } from "node:async_hooks"
import { RateLimitError } from "@hardcover/sdk"
import type { Transport } from "@hardcover/sdk"

const MAX_WAIT_MS = 10_000
const MS_PER_SECOND = 1000
const NO_WAIT = 0
const HTTP_OK = 200
const Document = Schema.fromJsonString(Schema.Struct({ query: Schema.String }))

/**
 * Whether a request body holds a mutation.
 * @param {string} body The GraphQL request body.
 * @returns {boolean} True for a mutation.
 */
const isMutation = (body: string): boolean =>
  pipe(
    Schema.decodeOption(Document)(body),
    Option.exists(({ query }) => pipe(query, Str.trimStart, Str.startsWith("mutation"))),
  )

/** What one tool call has waited so far, and whether it has changed anything. */
class WaitBudget {
  #changed = false
  #waitedMs = NO_WAIT

  /** From now on the call may wait as long as it needs. */
  public recordChange(): void {
    this.#changed = true
  }

  /**
   * Counts a wait that is about to start.
   * @param {number} ms How long it takes.
   * @throws {RateLimitError} When the call would have waited too long in total.
   */
  public spend(ms: number): void {
    if (!this.#changed && this.#waitedMs + ms > MAX_WAIT_MS) {
      const seconds = Math.ceil(ms / MS_PER_SECOND)
      throw new RateLimitError(`Hardcover has no room for this request for ${seconds} seconds`, seconds, "burst", undefined, undefined)
    }
    this.#waitedMs += ms
  }
}

/** An SDK call, and the budget of the tool call that makes it. */
interface SdkCall<Result> {
  readonly attempt: () => Promise<Result>
  readonly waits: WaitBudget
}

/** The budget of the tool call that is running. The SDK's client is shared by a connection's calls, so it can't hold one. */
const running = new AsyncLocalStorage<WaitBudget>()

/**
 * Runs an SDK call on a tool call's budget.
 * @param {object} call The SDK call.
 * @param {Function} call.attempt Makes the call.
 * @param {WaitBudget} call.waits The tool call's budget.
 * @returns {Promise} Its result.
 */
const withinBudget = <Result>({ attempt, waits }: SdkCall<Result>): Promise<Result> => running.run(waits, attempt)

/**
 * The SDK client options that keep its waits within the budget.
 * @param {Transport} transport How requests are sent.
 * @returns {object} The `sleep` and `transport` options.
 */
const waitLimited = (transport: Transport): { readonly sleep: (ms: number) => Promise<void>; readonly transport: Transport } => ({
  sleep: (ms) =>
    Effect.runPromise(
      Effect.suspend(() => {
        running.getStore()?.spend(ms)
        return Effect.sleep(Duration.millis(ms))
      }),
    ),
  transport: {
    send: (request) => {
      const budget = running.getStore()
      return transport.send(request).then((response) => {
        if (response.status === HTTP_OK && isMutation(request.body)) {
          budget?.recordChange()
        }
        return response
      })
    },
  },
})

/**
 * Application module, not a public API.
 * @internal
 */
export { WaitBudget, waitLimited, withinBudget }
/**
 * Application module, not a public API.
 * @internal
 */
export type { SdkCall }
