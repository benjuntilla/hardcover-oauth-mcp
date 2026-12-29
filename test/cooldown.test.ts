/** An account's cooldown storage: it keeps the block that lasts longest, and erases it once it has passed. */
import { Effect, Exit, Option } from "effect"
import { afterEach, describe, expect, setSystemTime, test } from "bun:test"
import { CooldownStore } from "#src/connection/cooldown.ts"
import { FakeStorage } from "#test/fake-storage.ts"
import type { RateLimitBlock } from "#src/connection/cooldown.ts"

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

const alarmFirst = Effect.gen(function* alarmFirst() {
  setSystemTime(START)
  const storage = Object.assign(new FakeStorage(), { setAlarm: () => Promise.reject(new Error("no alarm")) })
  const exit = yield* Effect.exit(new CooldownStore(storage).record(SHORT))
  expect(Exit.isFailure(exit)).toBe(true)
  expect([...storage.entries.values()]).toEqual([])
})

describe("cooldown storage", () => {
  afterEach(() => {
    setSystemTime()
  })

  test("keeps the block that lasts longest", () => Effect.runPromise(longestBlock))
  test("erases a block only once it has passed", () => Effect.runPromise(erasure))
  test("keeps no block that it can't schedule the erasure of", () => Effect.runPromise(alarmFirst))
})
