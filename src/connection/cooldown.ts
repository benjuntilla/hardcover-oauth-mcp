/**
 * The storage behind one account's rate-limit cooldown: the latest block Hardcover
 * announced, kept until it passes. Hardcover limits per account, so every connection
 * of an account shares one.
 */
import { Clock, Effect, Option, Schema, pipe } from "effect"

const BLOCK_KEY = "block"

/** Until when Hardcover refuses an account's requests, and which of its limits ran out. */
const BlockSchema = Schema.Struct({
  until: Schema.Finite,
  window: Schema.Literals(["burst", "daily"]),
})

type RateLimitBlock = typeof BlockSchema.Type

const Stored = Schema.OptionFromUndefinedOr(BlockSchema)

/** The writes that keep a block and schedule its erasure. */
interface CooldownWrites {
  readonly put: (key: string, value: RateLimitBlock) => Promise<void>
  readonly setAlarm: (scheduledTime: number) => Promise<void>
}

/** The Durable Object storage calls a cooldown makes. */
interface CooldownStorage extends CooldownWrites {
  readonly get: (key: string) => Promise<typeof Stored.Encoded>
  readonly deleteAll: () => Promise<void>
  readonly transaction: (change: (transaction: CooldownWrites) => Promise<void>) => Promise<void>
}

/** One account's cooldown. */
class CooldownStore {
  readonly #storage: CooldownStorage

  /**
   * A cooldown over the object's storage.
   * @param {CooldownStorage} storage The Durable Object's storage.
   */
  public constructor(storage: CooldownStorage) {
    this.#storage = storage
  }

  /**
   * The block in force, or none once it has passed.
   * @returns {Effect.Effect<Option.Option<RateLimitBlock>>} The block.
   */
  public current(): Effect.Effect<Option.Option<RateLimitBlock>> {
    return Effect.gen({ self: this }, function* currentBlock() {
      const stored = yield* Effect.promise(() => this.#storage.get(BLOCK_KEY)).pipe(
        Effect.flatMap(Schema.decodeUnknownEffect(Stored)),
        Effect.orDie,
      )
      const now = yield* Clock.currentTimeMillis
      return pipe(
        stored,
        Option.filter((block) => block.until > now),
      )
    })
  }

  /**
   * Keeps a block, unless the one in force lasts at least as long, and schedules its erasure.
   * @param {RateLimitBlock} block The block Hardcover announced.
   * @returns {Effect.Effect<void>} Done once stored.
   */
  public record(block: RateLimitBlock): Effect.Effect<void> {
    return Effect.gen({ self: this }, function* recordBlock() {
      const current = yield* this.current()
      if (Option.exists(current, (existing) => existing.until >= block.until)) {
        return
      }
      // Both or neither: a block without its alarm would never be erased.
      yield* Effect.promise(() =>
        this.#storage.transaction((transaction) => transaction.put(BLOCK_KEY, block).then(() => transaction.setAlarm(block.until))),
      )
    })
  }

  /**
   * Erases a block that has passed, so nothing is kept about an account that isn't limited.
   * @returns {Effect.Effect<void>} Done once erased, or at once while a block is in force.
   */
  public expire(): Effect.Effect<void> {
    return Effect.flatMap(
      this.current(),
      Option.match({
        onNone: () => Effect.promise(() => this.#storage.deleteAll()),
        onSome: (block) => Effect.promise(() => this.#storage.setAlarm(block.until)),
      }),
    )
  }
}

/**
 * Application module, not a public API.
 * @internal
 */
export { CooldownStore }
/**
 * Application module, not a public API.
 * @internal
 */
export type { CooldownStorage, CooldownWrites, RateLimitBlock }
