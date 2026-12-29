/** A stored connection, and a connection's Durable Object storage in memory with its alarm and the keys written to it. */
import type { ConnectionState } from "#src/connection/state.ts"
import { Option } from "effect"
import type { Storage } from "#src/connection/storage.ts"

/** What the storage holds under a key. */
type StoredValue = Awaited<ReturnType<Storage["get"]>>

const ALARM_AT = 1_000_000
const STATE_KEY = "state"

const STATE: ConnectionState = {
  accessToken: "a1",
  accessTokenExpiresAt: ALARM_AT,
  createdAt: ALARM_AT,
  hcUserId: 7,
  lastUsedAt: ALARM_AT,
  refreshToken: "r1",
  username: "reader",
}

interface ConnectionStorage {
  readonly storage: Storage
  readonly entries: Map<string, StoredValue>
  readonly alarm: { scheduled: Option.Option<number> }
  readonly writes: Array<string>
}

const connectionStorage = (stored: StoredValue): ConnectionStorage => {
  const entries = new Map<string, StoredValue>([[STATE_KEY, structuredClone(stored)]])
  const alarm = { scheduled: Option.some(ALARM_AT) }
  const writes: Array<string> = []
  const storage: Storage = {
    deleteAlarm: () => {
      alarm.scheduled = Option.none()
      return Promise.resolve()
    },
    deleteAll: () => {
      entries.clear()
      return Promise.resolve()
    },
    get: (key) => Promise.resolve(structuredClone(entries.get(key))),
    put: (key, value) => {
      writes.push(key)
      entries.set(key, structuredClone(value))
      return Promise.resolve()
    },
    setAlarm: (scheduledTime) => {
      alarm.scheduled = Option.some(scheduledTime)
      return Promise.resolve()
    },
  }
  return { alarm, entries, storage, writes }
}

export { ALARM_AT, STATE, STATE_KEY, connectionStorage }
export type { ConnectionStorage }
