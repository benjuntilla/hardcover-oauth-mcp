/** A Durable Object's storage in memory, with the alarms set on it. */
import type { CooldownStorage, RateLimitBlock } from "#src/connection/cooldown.ts"

class FakeStorage implements CooldownStorage {
  public readonly alarms: Array<number> = []
  public readonly entries = new Map<string, RateLimitBlock>()

  public readonly deleteAll = (): Promise<void> => {
    this.entries.clear()
    return Promise.resolve()
  }

  public readonly get = (key: string): Promise<RateLimitBlock | undefined> => Promise.resolve(this.entries.get(key))

  public readonly put = (key: string, value: RateLimitBlock): Promise<void> => {
    this.entries.set(key, value)
    return Promise.resolve()
  }

  public readonly setAlarm = (scheduledTime: number): Promise<void> => {
    this.alarms.push(scheduledTime)
    return Promise.resolve()
  }
}

export { FakeStorage }
