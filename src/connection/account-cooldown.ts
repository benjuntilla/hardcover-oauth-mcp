/**
 * One `AccountCooldown` per Hardcover account, named by the account's pseudonym (`grantUserId`).
 * It holds the account's rate-limit block, so a 429 that one connection gets stops the others too.
 */
import { Effect, Option } from "effect"
import { CooldownStore } from "#src/connection/cooldown.ts"
import { DurableObject } from "cloudflare:workers"
import type { RateLimitBlock } from "#src/connection/cooldown.ts"
import { platform } from "#src/platform.ts"

/** The Durable Object. */
class AccountCooldown extends DurableObject {
  readonly #store = new CooldownStore(this.ctx.storage)

  /**
   * The block in force.
   * @returns {Promise<RateLimitBlock | undefined>} The block, if any.
   */
  public current(): Promise<RateLimitBlock | undefined> {
    return platform.runPromise(Effect.map(this.#store.current(), Option.getOrUndefined))
  }

  /**
   * Keeps a block Hardcover announced.
   * @param {RateLimitBlock} block The block.
   * @returns {Promise<void>} Resolves once stored.
   */
  public record(block: RateLimitBlock): Promise<void> {
    return platform.runPromise(this.#store.record(block))
  }

  /**
   * Erases the block once it has passed.
   * @returns {Promise<void>} Resolves once handled.
   */
  public override alarm(): Promise<void> {
    return platform.runPromise(this.#store.expire())
  }
}

/**
 * Application module, not a public API.
 * @internal
 */
export { AccountCooldown }
