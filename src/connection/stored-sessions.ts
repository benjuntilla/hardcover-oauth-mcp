/**
 * The MCP sessions a connection stores, so that they outlive the Durable Object's memory. Only protocol versions before
 * 2026-07-28 have sessions. All of them are one stored value: starting a session is one write, which also drops the
 * sessions that expired or are over the cap.
 */
import { Array as Arr, Schema, pipe } from "effect"

/** Clients often start a session per conversation and never end it, so only the newest are kept. */
const MAX_SESSIONS = 100
const TTL_DAYS = 30
const HOURS_PER_DAY = 24
const SECONDS_PER_HOUR = 3600
const MILLIS_PER_SECOND = 1000
/** How long after it started a session can still be restored. */
const SESSION_TTL_MS = TTL_DAYS * HOURS_PER_DAY * SECONDS_PER_HOUR * MILLIS_PER_SECOND

const StoredSession = Schema.Struct({
  id: Schema.String,
  /** The `initialize` message that starts the session again. */
  initialize: Schema.String,
  protocolVersion: Schema.String,
  startedAt: Schema.Finite,
})

type StoredSession = typeof StoredSession.Type

/** Oldest first. */
const StoredSessions = Schema.Array(StoredSession)

type StoredSessions = typeof StoredSessions.Type

/**
 * The sessions that haven't expired.
 * @param {object} options The sessions and the time.
 * @param {StoredSessions} options.sessions The stored sessions.
 * @param {number} options.now Epoch milliseconds.
 * @returns {StoredSessions} Those that can still be restored.
 */
const unexpired = (options: { readonly sessions: StoredSessions; readonly now: number }): StoredSessions =>
  Arr.filter(options.sessions, (session) => session.startedAt + SESSION_TTL_MS > options.now)

/**
 * The sessions to store once another starts: the newest, without expired ones.
 * @param {object} options The sessions.
 * @param {StoredSessions} options.sessions The stored sessions.
 * @param {StoredSession} options.started The new session.
 * @returns {StoredSessions} The sessions to store.
 */
const withSession = (options: { readonly sessions: StoredSessions; readonly started: StoredSession }): StoredSessions => {
  const { sessions, started } = options
  return pipe(unexpired({ now: started.startedAt, sessions }), Arr.append(started), Arr.takeRight(MAX_SESSIONS))
}

/**
 * Application module, not a public API.
 * @internal
 */
export { MAX_SESSIONS, SESSION_TTL_MS, StoredSessions, unexpired, withSession }
/**
 * Application module, not a public API.
 * @internal
 */
export type { StoredSession }
