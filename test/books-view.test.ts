import { describe, expect, test } from "bun:test"
import { isFailure, shelfOf } from "#views/books/shelf.ts"
import { Option } from "effect"

const JSON_NULL = Option.getOrNull(Option.none())
const book = {
  cachedContributors: [{ author: { name: "Frank Herbert" } }, { author: { name: "Narrator" }, contribution: "Narrator" }],
  cachedImage: { url: "https://assets.hardcover.app/dune.jpg" },
  pages: 600,
  slug: "dune",
  title: "Dune",
}

describe("books view", () => {
  test("reads the SDK's open session and uses its edition length", () => {
    const userBookReads = [
      { finishedAt: "2025-02-03", progressPages: 600 },
      { edition: { pages: 400 }, finishedAt: JSON_NULL, progressPages: 100 },
    ]
    const shelf = shelfOf({ input: {}, result: { books: [{ book, rating: 4.5, userBookReads }] } })
    expect(shelf.heading).toBe("Currently Reading")
    const [first] = shelf.books
    expect(first).toMatchObject({
      authors: "Frank Herbert",
      cover: book.cachedImage.url,
      progress: { fraction: 0.25, label: "p. 100 of p. 400" },
      rating: 4.5,
      url: "https://hardcover.app/books/dune",
    })
  })

  test("shows listening time on a paged shelf and rejects off-site covers", () => {
    const books = [
      {
        book: { audioSeconds: 7200, cachedImage: { url: "https://assets.hardcover.app.example/cover.jpg" }, title: "Dune" },
        userBookReads: [{ finishedAt: JSON_NULL, progressSeconds: 3600 }],
      },
    ]
    const shelf = shelfOf({ input: { status: "currently_reading" }, result: { books, total: 3 } })
    expect(shelf.count).toBe("1 of 3")
    const [first] = shelf.books
    expect(first?.cover).toBeUndefined()
    expect(first?.progress).toEqual({ fraction: 0.5, label: "1:00 of 2:00" })
  })

  test("distinguishes an empty shelf from a tool error", () => {
    const structuredContent = { books: [], total: 0 }
    expect(isFailure({ structuredContent })).toBe(false)
    expect(isFailure({ isError: true, structuredContent })).toBe(true)
    expect(isFailure({})).toBe(true)
  })
})
