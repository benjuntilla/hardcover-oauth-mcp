/**
 * Tools that make the same change to several books in one call. A change to one book stands whatever happens to the
 * next, so these report on each book instead of failing as a whole.
 */
import { Array as Arr, Effect, Predicate, Result, Schema, Struct, pipe } from "effect"
import { HardcoverError } from "#src/hardcover/errors.ts"
import { Id } from "./common.ts"
import { Session } from "#src/mcp/session.ts"

const MIN_BOOKS = 1
/**
 * Each book costs one request, plus one to look them all up. Hardcover gives an account a burst of 10 requests and then
 * one a second, and a call may wait 10 seconds in total (`MAX_WAIT_MS`), so a rested account has room for 20 requests.
 * This leaves some for the calls that found the books, such as a search or the call before.
 */
const MAX_BOOKS = 15
const FIRST = 0
const NEXT = 1

/** Refusals that hold for every book. Hardcover made no change, and more requests could get the server banned. */
const REFUSALS: ReadonlySet<HardcoverError["kind"]> = new Set(["forbidden", "rate_limited", "reauth"])

/**
 * Failures the next book would likely share. A timeout takes about half a minute, so a second one would outlast the
 * client's patience. `unavailable` covers server errors and answers this server doesn't recognise. The change that
 * failed may still have been made.
 */
const OUTAGES: ReadonlySet<HardcoverError["kind"]> = new Set(["timeout", "unavailable"])

const BookIds = Schema.Array(Id("Book id."))
  .check(Schema.isMinLength(MIN_BOOKS), Schema.isMaxLength(MAX_BOOKS))
  .annotate({ description: `Book ids, up to ${MAX_BOOKS}. Pass books together rather than one per call.` })

const BATCH_ADVICE =
  "Returns the books done, those that failed and why, and those notTried. A used-up rate limit stops the call: wait as long as " +
  "the error says, then call again with the book it stopped at and the ones notTried."

const Failure = Schema.Struct({ bookId: Schema.Int, error: Schema.String })

/** What a batch returns for each book it changed. */
type DoneSchema<Fields extends Schema.Struct.Fields> = Schema.Struct<
  Struct.Simplify<Readonly<Struct.Assign<Fields, { readonly bookId: Schema.Int }>>>
>

/**
 * The result of a batch.
 * @param {Schema.Struct.Fields} fields What it returns for a changed book, besides the book's id.
 * @returns {Schema.Struct} The result schema.
 */
const BatchResult = <Fields extends Schema.Struct.Fields>(
  fields: Fields,
): Schema.Struct<{
  readonly done: Schema.$Array<DoneSchema<Fields>>
  readonly failed: Schema.$Array<typeof Failure>
  readonly notTried: Schema.$Array<Schema.Int>
}> =>
  Schema.Struct({
    done: Schema.Array(Schema.Struct(fields).mapFields(Struct.assign({ bookId: Schema.Int }))),
    failed: Schema.Array(Failure),
    notTried: Schema.Array(Schema.Int),
  })

/** What became of each book. */
interface Outcome<Done> {
  readonly done: ReadonlyArray<Done & { readonly bookId: number }>
  readonly failed: ReadonlyArray<typeof Failure.Type>
  readonly notTried: ReadonlyArray<number>
}

/**
 * Changes books one after another. A failure is reported for its book and the rest go on, except that a refusal or an
 * outage ends the batch. A refusal of the first book fails the whole call, since there is nothing else to report.
 * @param {object} options The books and the change.
 * @param {ReadonlyArray<number>} options.bookIds The books, without duplicates.
 * @param {Function} options.change Changes one book.
 * @returns {Effect.Effect} What became of each book.
 */
const eachBook = <Done extends object>(options: {
  readonly bookIds: ReadonlyArray<number>
  readonly change: (bookId: number) => Effect.Effect<Done, HardcoverError, Session>
}): Effect.Effect<Outcome<Done>, HardcoverError, Session> =>
  Effect.gen(function* changeBooks() {
    const { bookIds, change } = options
    const { waits } = yield* Session
    waits.keepLimit()
    const done: Array<Done & { readonly bookId: number }> = []
    const failed: Array<typeof Failure.Type> = []
    for (const [index, bookId] of bookIds.entries()) {
      const result = yield* Effect.result(change(bookId))
      if (Result.isSuccess(result)) {
        done.push({ ...result.success, bookId })
      } else {
        const { failure } = result
        const refused = REFUSALS.has(failure.kind)
        if (refused && index === FIRST) {
          return yield* failure
        }
        failed.push({ bookId, error: failure.message })
        if (refused || OUTAGES.has(failure.kind)) {
          return { done, failed, notTried: pipe(bookIds, Arr.drop(index + NEXT)) }
        }
      }
    }
    return { done, failed, notTried: [] }
  })

/**
 * Drops duplicate books, and refuses options that only make sense for one book when there are more.
 * @param {object} options What the caller passed.
 * @param {ReadonlyArray<number>} options.bookIds The books.
 * @param {Readonly<Record<string, number | undefined>>} options.single The options for one book, by parameter name.
 * @returns {Effect.Effect<ReadonlyArray<number>, HardcoverError>} Each book once.
 */
const distinctBooks = (options: {
  readonly bookIds: ReadonlyArray<number>
  readonly single: Readonly<Record<string, number | undefined>>
}): Effect.Effect<ReadonlyArray<number>, HardcoverError> => {
  const { bookIds, single } = options
  const books = Arr.dedupe(bookIds)
  const given = pipe(
    Struct.keys(single),
    Arr.filter((name) => Predicate.isNotUndefined(single[name])),
  )
  return books.length > MIN_BOOKS && Arr.isReadonlyArrayNonEmpty(given)
    ? HardcoverError.make({
        kind: "invalid",
        message: `Pass ${pipe(given, Arr.join(" and "))} with one book only. Nothing was changed.`,
      })
    : Effect.succeed(books)
}

/**
 * Application module, not a public API.
 * @internal
 */
export { BATCH_ADVICE, BatchResult, BookIds, distinctBooks, eachBook }
