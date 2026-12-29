/** The rate-limit cooldown of a Hardcover account, as its connections reach it. */
import { Effect, Option } from "effect"
import type { AccountCooldown } from "#src/connection/account-cooldown.ts"
import type { Cooldown } from "#src/hardcover/wait-limit.ts"
import type { Env } from "#src/env.ts"
import { grantUserId } from "#src/oauth/secrets.ts"

/**
 * The cooldown an account's connections share. Its object is named by the account's pseudonym, since traces record
 * the name.
 * @param {object} options The account.
 * @param {Env} options.env The Worker bindings.
 * @param {number} options.hcUserId The Hardcover user id.
 * @returns {Cooldown} The cooldown.
 */
const accountCooldown = (options: { readonly env: Env; readonly hcUserId: number }): Cooldown => {
  const { env, hcUserId } = options
  const name = grantUserId({ clientSecret: env.HARDCOVER_CLIENT_SECRET, hcUserId })
  const ask = <Result>(use: (account: DurableObjectStub<AccountCooldown>) => Promise<Result>): Effect.Effect<Result> =>
    Effect.promise(() => name.then((id) => use(env.ACCOUNT_COOLDOWN.getByName(id))))
  return {
    current: () =>
      Effect.map(
        ask((account) => account.current()),
        Option.fromNullishOr,
      ),
    record: (block) => ask((account) => account.record(block)),
  }
}

/**
 * Application module, not a public API.
 * @internal
 */
export { accountCooldown }
