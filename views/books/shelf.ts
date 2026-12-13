/** The library tools return the SDK's LibraryListItem rows, not raw GraphQL field names. */
import { isRecord, objectAt } from "#views/shared/json.ts"
import type { JsonObject } from "#views/shared/json.ts"

const STATUS = new Map([
  ["want_to_read", "Want to Read"],
  ["currently_reading", "Currently Reading"],
  ["read", "Read"],
  ["paused", "Paused"],
  ["did_not_finish", "Did Not Finish"],
  ["ignored", "Ignored"],
])
// Hardcover's UserBookStatus IDs start at one.
const LABELS = [undefined, ...STATUS.values()]
const MAX_RATING = 5
const ZERO = 0
const FULL = 1
const MINUTE = 60
const HOUR = 3600
const MINUTE_DIGITS = 2

interface Progress {
  readonly label: string
  readonly fraction: number | undefined
}

interface Book {
  readonly title: string
  readonly authors: string
  readonly url: string | undefined
  readonly cover: string | undefined
  readonly status: string | undefined
  readonly rating: number | undefined
  readonly progress: Progress | undefined
}

interface Shelf {
  readonly books: ReadonlyArray<Book>
  readonly heading: string
  readonly count: string
  readonly layout: "grid" | "list"
}

const rows = (value: unknown): ReadonlyArray<JsonObject> => (Array.isArray(value) ? value.filter((item: unknown) => isRecord(item)) : [])
const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > ZERO
const duration = (seconds: number): string =>
  `${Math.floor(seconds / HOUR)}:${String(Math.floor(seconds / MINUTE) % MINUTE).padStart(MINUTE_DIGITS, "0")}`
const page = (pages: number): string => `p. ${pages}`

/**
 * Show the location even when Hardcover has no length for the edition.
 * @param {number} at The page or listening position.
 * @param {unknown} total The page count or duration.
 * @param {Function} format Formats a position.
 * @returns {Progress} The location and optional progress bar.
 */
const progressOf = (at: number, total: unknown, format: (position: number) => string): Progress =>
  positive(total)
    ? { fraction: Math.min(FULL, at / total), label: `${format(at)} of ${format(total)}` }
    : { fraction: undefined, label: format(at) }

const readingProgress = (row: JsonObject): Progress | undefined => {
  const read = rows(row.userBookReads).find((entry) => entry.finishedAt === null)
  if (read === undefined) {
    return undefined
  }
  const edition = objectAt(read, "edition")
  const length = (key: string): unknown => edition[key] ?? objectAt(row, "edition")[key] ?? objectAt(row, "book")[key]
  if (positive(read.progressSeconds)) {
    return progressOf(read.progressSeconds, length("audioSeconds"), duration)
  }
  if (positive(read.progressPages)) {
    return progressOf(read.progressPages, length("pages"), page)
  }
  return undefined
}

const coverOf = (item: JsonObject): string | undefined => {
  const { url } = objectAt(item, "cachedImage")
  return typeof url === "string" && url.startsWith("https://assets.hardcover.app/") ? url : undefined
}

const authorsOf = (book: JsonObject): string =>
  rows(book.cachedContributors)
    .filter((credit) => typeof credit.contribution !== "string" || credit.contribution === "Author")
    .map((credit) => objectAt(credit, "author").name)
    .filter((name) => typeof name === "string")
    .join(", ")

const bookOf = (row: JsonObject, withStatus: boolean): Book | undefined => {
  const book = objectAt(row, "book")
  const { title, slug } = book
  if (typeof title !== "string" || title === "") {
    return undefined
  }
  return {
    authors: authorsOf(book),
    cover: coverOf(objectAt(row, "edition")) ?? coverOf(book),
    progress: readingProgress(row),
    rating: positive(row.rating) && row.rating <= MAX_RATING ? row.rating : undefined,
    status: withStatus && typeof row.statusId === "number" ? LABELS[row.statusId] : undefined,
    title,
    url: typeof slug === "string" && slug !== "" ? `https://hardcover.app/books/${encodeURIComponent(slug)}` : undefined,
  }
}

const isFailure = (result: JsonObject): boolean => result.isError === true || !Array.isArray(objectAt(result, "structuredContent").books)

/**
 * Only hardcover_list_library returns a total. The other tool always shows Currently Reading.
 * @param {object} options The input and structured result from the host.
 * @param {JsonObject} options.input The tool arguments.
 * @param {unknown} options.result The tool result.
 * @returns {Shelf} The books to display.
 */
const shelfOf = ({ input, result }: { readonly input: JsonObject; readonly result: unknown }): Shelf => {
  const data = isRecord(result) ? result : {}
  const status = typeof data.total === "number" ? input.status : "currently_reading"
  const heading = typeof status === "string" ? STATUS.get(status) : undefined
  const books = rows(data.books)
    .map((row) => bookOf(row, heading === undefined))
    .filter((book) => book !== undefined)
  const shown = books.length
  return {
    books,
    count: typeof data.total === "number" && data.total > shown ? `${shown} of ${data.total}` : String(shown),
    heading: heading ?? "Library",
    layout: status === "currently_reading" ? "list" : "grid",
  }
}

export { isFailure, shelfOf }
export type { Book, Shelf }
