/**
 * Prompts: templates people pick in their client, often as slash commands, for the common tasks. A connection lists
 * only the prompts its scopes can carry out. Book arguments complete from the Currently Reading shelf, which is fetched
 * at most once a minute because clients ask for completions as the user types and Hardcover's rate limit is per user.
 */
import { Array as Arr, DateTime, Effect, Exit, Layer, Option, Predicate, Schema, pipe } from "effect"
import { McpServer } from "effect/ai"
import { Session } from "#src/mcp/session.ts"
import { currentlyReading } from "#src/mcp/tools/library-handlers.ts"
import { matchSorter } from "match-sorter"

const MAX_SUGGESTIONS = 10
const TITLES_TTL = "1 minute"
const NO_CACHE = 0
const RECENT_YEARS = 5
const RATINGS = ["5", "4.5", "4", "3.5", "3", "2.5", "2", "1.5", "1", "0.5"] as const

type Suggest = (input: string) => Effect.Effect<Array<string>>

interface PromptEntry {
  /** Every scope the tools behind the prompt need. */
  readonly scopes: ReadonlyArray<string>
  readonly layer: Layer.Layer<never>
}

const Book = Schema.String.annotate({ description: "A book on your Currently Reading shelf." })

/**
 * The suggestions among `values` that match what has been typed so far: best match first, otherwise in their given order.
 * @param {ReadonlyArray<string>} values Every suggestion, in the order to offer equally good matches.
 * @param {string} input What has been typed.
 * @returns {Array<string>} At most ten suggestions.
 */
const matching = (values: ReadonlyArray<string>, input: string): Array<string> =>
  pipe(matchSorter(values, input, { baseSort: (self, that) => self.index - that.index }), Arr.take(MAX_SUGGESTIONS))

const currentYear: Effect.Effect<number> = DateTime.now.pipe(Effect.map((now) => DateTime.getPartUtc(now, "year")))

/**
 * Completes a year from this one and the four before it, newest first.
 * @param {string} input What has been typed.
 * @returns {Effect.Effect<Array<string>>} The matching years.
 */
const suggestYear: Suggest = (input) =>
  currentYear.pipe(
    Effect.map((year) =>
      pipe(
        RECENT_YEARS,
        Arr.makeBy((back) => String(year - back)),
      ),
    ),
    Effect.map((years) => matching(years, input)),
  )

/**
 * Logging progress on a book being read.
 * @param {Suggest} suggestTitle Completes a title from the Currently Reading shelf.
 * @returns {PromptEntry} The prompt.
 */
const logProgress = (suggestTitle: Suggest): PromptEntry => ({
  layer: McpServer.prompt({
    completion: { book: suggestTitle },
    content: ({ book, progress }) => Effect.succeed(`I'm at ${progress} in ${book}. Update my reading progress on Hardcover.`),
    description: "Update where you are in a book you're reading.",
    name: "log_progress",
    parameters: {
      book: Book,
      progress: Schema.String.annotate({ description: "Where you are: a page, a percentage, or a time for audiobooks." }),
    },
    title: "Log reading progress",
  }),
  scopes: ["read:library", "write:library"],
})

/**
 * Finishing a book, optionally with a rating.
 * @param {Suggest} suggestTitle Completes a title from the Currently Reading shelf.
 * @returns {PromptEntry} The prompt.
 */
const finishBook = (suggestTitle: Suggest): PromptEntry => ({
  layer: McpServer.prompt({
    completion: { book: suggestTitle, rating: (input) => Effect.succeed(matching(RATINGS, input)) },
    content: ({ book, rating }) =>
      Effect.succeed(
        Option.match(Option.fromNullishOr(rating), {
          onNone: () => `I finished ${book} today. Mark it as read on Hardcover.`,
          onSome: (stars) => `I finished ${book} today. Mark it as read on Hardcover and rate it ${stars} stars.`,
        }),
      ),
    description: "Mark a book you're reading as read, and optionally rate it.",
    name: "finish_book",
    parameters: {
      book: Book,
      rating: Schema.optionalKey(Schema.String.annotate({ description: "Stars from 0.5 to 5, in halves." })),
    },
    title: "Finish a book",
  }),
  scopes: ["read:library", "write:library"],
})

const nextReadRequest = (mood: string | undefined): string =>
  pipe(
    Option.fromNullishOr(mood),
    Option.map((wanted) => `I'm in the mood for ${wanted}.`),
    Option.toArray,
    Arr.prepend("Help me pick my next book from my Want to Read shelf on Hardcover."),
    Arr.append("Use the books I've rated highly to suggest three, with a sentence on why each fits."),
    Arr.join(" "),
  )

/** Suggestions from the Want to Read shelf. */
const pickNextRead: PromptEntry = {
  layer: McpServer.prompt({
    content: ({ mood }) => Effect.succeed(nextReadRequest(mood)),
    description: "Get suggestions from your Want to Read shelf, based on what you've rated highly.",
    name: "pick_next_read",
    parameters: {
      mood: Schema.optionalKey(
        Schema.String.annotate({ description: "What you're in the mood for, such as something short or a mystery." }),
      ),
    },
    title: "Pick my next read",
  }),
  scopes: ["read:library"],
}

/** A summary of a year of reading. */
const yearInReview: PromptEntry = {
  layer: McpServer.prompt({
    completion: { year: suggestYear },
    content: ({ year }) =>
      Option.match(Option.fromNullishOr(year), { onNone: () => currentYear.pipe(Effect.map(String)), onSome: Effect.succeed }).pipe(
        Effect.map(
          (chosen) =>
            `Review my ${chosen} reading on Hardcover: the books I finished, how many pages that came to, my highest-rated books, ` +
            "and how I did against my reading goal.",
        ),
      ),
    description: "Sum up a year of reading: books finished, pages, favorites, and your reading goal.",
    name: "year_in_review",
    parameters: {
      year: Schema.optionalKey(Schema.String.annotate({ description: "The year, such as 2025. Defaults to this year." })),
    },
    title: "Year in review",
  }),
  scopes: ["read:library", "read:goals"],
}

/**
 * The prompts a connection's scopes allow, with title completion cached for the connection.
 * @param {ReadonlySet<string>} granted The connection's scopes.
 * @returns {Layer.Layer<never, never, Session>} The prompts.
 */
const PromptsLive = (granted: ReadonlySet<string>): Layer.Layer<never, never, Session> =>
  Layer.unwrap(
    Effect.gen(function* registerPrompts() {
      const session = yield* Session
      const titles = yield* currentlyReading().pipe(
        Effect.map((data) =>
          pipe(
            data.books,
            Arr.map((row) => row.book.title),
            Arr.filter(Predicate.isNotNullish),
            Arr.dedupe,
          ),
        ),
        Effect.provideService(Session, session),
        Effect.cachedWithTTL((exit) => (Exit.isSuccess(exit) ? TITLES_TTL : NO_CACHE)),
      )
      const suggestTitle: Suggest = (input) =>
        titles.pipe(
          Effect.map((all) => matching(all, input)),
          Effect.orElseSucceed(() => Arr.empty<string>()),
        )
      return pipe(
        [logProgress(suggestTitle), finishBook(suggestTitle), pickNextRead, yearInReview],
        Arr.filter((entry) =>
          pipe(
            entry.scopes,
            Arr.every((scope) => granted.has(scope)),
          ),
        ),
        Arr.map((entry) => entry.layer),
        (layers) => Layer.mergeAll(Layer.empty, ...layers),
      )
    }),
  )

/**
 * Application module, not a public API.
 * @internal
 */
export { PromptsLive }
