/** An account's cooldown storage: it keeps the block that lasts longest, and erases it once it has passed. */
import { Effect, Exit, Option } from "effect"
import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { CooldownStore } from "#src/connection/cooldown.ts"
import { FakeStorage } from "#test/fake-storage.ts"
import type { CooldownStorage, RateLimitBlock } from "#src/connection/cooldown.ts"

const START = 1_000_000
const LONG: RateLimitBlock = { until: START + 2000, window: "daily" }
const SHORT: RateLimitBlock = { until: START + 1000, window: "burst" }

const longestBlock = Effect.gen(function* longestBlock() {
  setSystemTime(START)
  const storage = new FakeStorage()
  const store = new CooldownStore(storage)
  yield* store.record(LONG)
  yield* store.record(SHORT)
  const current = yield* store.current()
  expect(current).toEqual(Option.some(LONG))
  expect(storage.alarms).toEqual([LONG.until])
})

const erasure = Effect.gen(function* erasure() {
  setSystemTime(START)
  const storage = new FakeStorage()
  const store = new CooldownStore(storage)
  yield* store.record(SHORT)
  yield* store.expire()
  expect([...storage.entries.values()]).toEqual([SHORT])

  setSystemTime(SHORT.until)
  const current = yield* store.current()
  expect(current).toEqual(Option.none())
  yield* store.expire()
  expect([...storage.entries.values()]).toEqual([])
})

const refuse = (): Promise<never> => Promise.reject(new Error("storage failed"))

/**
 * A block that can't be saved whole leaves the one before it, and its erasure, as they were.
 * @param {Partial<CooldownStorage>} failing The storage call that fails.
 * @returns {Effect.Effect<void>} The test.
 */
const savesWhole = (failing: Partial<CooldownStorage>): Effect.Effect<void> =>
  Effect.gen(function* savesWhole() {
    setSystemTime(START)
    const storage = new FakeStorage()
    yield* new CooldownStore(storage).record(SHORT)
    const exit = yield* Effect.exit(new CooldownStore(Object.assign(storage, failing)).record(LONG))
    expect(Exit.isFailure(exit)).toBe(true)
    expect([...storage.entries.values()]).toEqual([SHORT])
    expect(storage.alarms).toEqual([SHORT.until])
  })

describe("cooldown storage", () => {
  afterEach(() => {
    setSystemTime()
  })

  test("keeps the block that lasts longest", () => Effect.runPromise(longestBlock))
  test("erases a block only once it has passed", () => Effect.runPromise(erasure))
  test("changes nothing when the block can't be stored", () => Effect.runPromise(savesWhole({ put: refuse })))
  test("changes nothing when the erasure can't be scheduled", () => Effect.runPromise(savesWhole({ setAlarm: refuse })))
})
