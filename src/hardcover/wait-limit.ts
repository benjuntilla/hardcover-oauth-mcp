/**
 * How long one tool call may wait for Hardcover's rate limit.
 *
 * The SDK holds a request back until the account has room for it, however long that takes, and the MCP client only sees
 * a call that hangs. Past `MAX_WAIT_MS` the call fails with the time to wait instead, so the client can retry or do
 * something else. The refused request was never sent, or Hardcover answered it with a 429, so retrying is safe.
 *
 * Once a call has changed something it may wait as long as it needs. A change made of several requests, such as
 * reordering a list, would otherwise be left half done. The daily limit is the exception, since it can take hours, and
 * so is a call that can stop between its changes.
 *
 * After a 429, no connection of the account sends anything more until the limit it names has reset. The SDK alone would
 * send a request for every later call. Hardcover bans the IP address of clients that do that, and this server's users
 * all share Cloudflare's.
 */
import { Clock, Duration, Effect, Option, Schema, String as Str, pipe } from "effect"
import { HardcoverClient, RateLimitError } from "@hardcover/sdk"
import type { HttpResponse, Transport } from "@hardcover/sdk"
import { AsyncLocalStorage } from "node:async_hooks"
import type { Cause } from "effect"
import type { RateLimitBlock } from "#src/connection/cooldown.ts"

const MAX_WAIT_MS = 10_000
const MS_PER_SECOND = 1000
const NO_WAIT = 0
const NO_RETRIES = 0
const HTTP_OK = 200
const HTTP_TOO_MANY_REQUESTS = 429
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

/** A wait for one of Hardcover's limits. */
interface Wait {
  readonly ms: number
  readonly window: RateLimitError["window"]
}

/** An account's rate-limit block, shared by its connections. Failing to reach it is a defect. */
interface Cooldown {
  readonly current: () => Effect.Effect<Option.Option<RateLimitBlock>>
  readonly record: (block: RateLimitBlock) => Effect.Effect<void>
}

/** What one tool call has waited so far, and whether it has changed anything. */
class WaitBudget {
  #changed = false
  #limited = false
  #waitedMs = NO_WAIT

  /** From now on the call may wait as long as it needs, except for the daily limit. */
  public recordChange(): void {
    this.#changed = true
  }

  /** For a call that can stop between its changes: a change doesn't let it wait longer. */
  public keepLimit(): void {
    this.#limited = true
  }

  /**
   * Counts a wait that is about to start.
   * @param {Wait} wait How long it takes, and for which limit.
   * @throws {RateLimitError} When the call would have waited too long in total.
   */
  public spend({ ms, window }: Wait): void {
    const mayWaitLonger = this.#changed && !this.#limited && window === "burst"
    if (!mayWaitLonger && this.#waitedMs + ms > MAX_WAIT_MS) {
      const seconds = Math.ceil(ms / MS_PER_SECOND)
      throw new RateLimitError(`Hardcover has no room for this request for ${seconds} seconds`, seconds, window, undefined, undefined)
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
 * Waits within the running tool call's budget.
 * @param {Wait} wait The wait.
 * @returns {Effect.Effect<void>} Done after the wait. Dies with a `RateLimitError` at once when it is too long.
 */
const pause = (wait: Wait): Effect.Effect<void> =>
  Effect.suspend(() => {
    running.getStore()?.spend(wait)
    return Effect.sleep(Duration.millis(wait.ms))
  })

/**
 * How long a failed request asks to wait.
 * @param {unknown} error What the SDK threw.
 * @returns {Option.Option<Wait>} The wait, or none for a failure that isn't a rate limit.
 */
const waitAsked = (error: unknown): Option.Option<Wait> =>
  error instanceof RateLimitError ? Option.some({ ms: error.retryAfterSeconds * MS_PER_SECOND, window: error.window }) : Option.none()

/**
 * The SDK's own reading of a 429: which limit ran out, and for how long. The SDK doesn't export its header parser, so a
 * client that only ever gets this answer reads it.
 * @param {HttpResponse} response The 429.
 * @returns {Effect.Effect<Option.Option<Wait>>} The wait it asks for.
 */
const readRefusal = (response: HttpResponse): Effect.Effect<Option.Option<Wait>> => {
  const reader = new HardcoverClient({
    maxRetries: NO_RETRIES,
    token: "unused",
    transport: { send: (): Promise<HttpResponse> => Promise.resolve(response) },
  })
  return Effect.promise(() => reader.graphql("query { __typename }").then(() => Option.none(), waitAsked))
}

const unreachable = (cause: Cause.Cause<never>): Effect.Effect<void> =>
  Effect.logError("[hardcover-oauth-mcp] defect: account cooldown failed:", cause)

/** The limit Hardcover last refused the account for. */
class Refusal {
  readonly #cooldown: Cooldown
  /** This connection's own copy, for when the shared one can't be reached. */
  #known: RateLimitBlock = { until: NO_WAIT, window: "burst" }

  /**
   * The refusals of one connection.
   * @param {Cooldown} cooldown The block the account's connections share.
   */
  public constructor(cooldown: Cooldown) {
    this.#cooldown = cooldown
  }

  /**
   * Holds a request back until the limit has reset.
   * @returns {Effect.Effect<void>} Done once it has. Dies with a `RateLimitError` when that takes too long.
   */
  public clear(): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* waitForLimit() {
      const shared = yield* this.#cooldown.current().pipe(Effect.catchCause((cause) => Effect.as(unreachable(cause), Option.none())))
      this.#keep(shared)
      const now = yield* Clock.currentTimeMillis
      const { until, window } = this.#known
      if (until > now) {
        yield* pause({ ms: until - now, window })
        // Another call may have been refused in the meantime.
        yield* this.clear()
      }
    })
  }

  /**
   * Remembers a 429 for all the account's connections.
   * @param {HttpResponse} response The 429.
   * @returns {Effect.Effect<void>} Done once remembered.
   */
  public record(response: HttpResponse): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* recordRefusal() {
      const wait = yield* readRefusal(response)
      const now = yield* Clock.currentTimeMillis
      const block = Option.map(wait, ({ ms, window }): RateLimitBlock => ({ until: now + ms, window }))
      this.#keep(block)
      yield* Option.match(block, {
        onNone: () => Effect.void,
        onSome: (known) => this.#cooldown.record(known).pipe(Effect.catchCause(unreachable)),
      })
    })
  }

  /**
   * Keeps a block, unless the known one lasts longer.
   * @param {Option.Option<RateLimitBlock>} block The block, if there is one.
   */
  #keep(block: Option.Option<RateLimitBlock>): void {
    if (Option.isSome(block) && block.value.until > this.#known.until) {
      this.#known = block.value
    }
  }
}

/** How requests are sent, and the account's block. */
interface LimitedTransport {
  readonly cooldown: Cooldown
  readonly transport: Transport
}

/**
 * The SDK client options that keep its waits within the budget, and hold requests back after a 429.
 * @param {LimitedTransport} options How requests are sent, and the account's block.
 * @returns {object} The `sleep` and `transport` options.
 */
const waitLimited = ({
  cooldown,
  transport,
}: LimitedTransport): { readonly sleep: (ms: number) => Promise<void>; readonly transport: Transport } => {
  const refusal = new Refusal(cooldown)
  return {
    // The SDK knows only its own client's limits. The account's block comes first, since it can last much longer.
    sleep: (ms) =>
      refusal.clear().pipe(
        Effect.timed,
        Effect.flatMap(([waited]) => pause({ ms: Math.max(ms - Duration.toMillis(waited), NO_WAIT), window: "burst" })),
        Effect.runPromise,
      ),
    transport: {
      // The request itself stays outside Effect: the SDK recognizes its transport's own failures.
      send: (request) => {
        const budget = running.getStore()
        return Effect.runPromise(refusal.clear())
          .then(() => transport.send(request))
          .then((response) => {
            if (response.status === HTTP_OK && isMutation(request.body)) {
              budget?.recordChange()
            }
            return response.status === HTTP_TOO_MANY_REQUESTS
              ? refusal.record(response).pipe(Effect.as(response), Effect.runPromise)
              : response
          })
      },
    },
  }
}

/**
 * Application module, not a public API.
 * @internal
 */
export { WaitBudget, waitLimited, withinBudget }
/**
 * Application module, not a public API.
 * @internal
 */
export type { Cooldown, SdkCall }
