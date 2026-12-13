/** Draws a shelf. Every string from Hardcover goes in as text, never as markup. */
import type { Book, Shelf } from "#views/books/shelf.ts"
import { openLink } from "#views/shared/bridge.ts"

const PERCENT = 100
const WHOLE_STAR = 1
const HALF_STAR = 0.5
const EMPTY = 0

/**
 * Makes an element with a class and, optionally, text.
 * @param {string} tag The tag name.
 * @param {string} className The class.
 * @param {string} text Its text, if any.
 * @returns {HTMLElement} The element.
 */
const element = (tag: string, className: string, text?: string): HTMLElement =>
  Object.assign(document.createElement(tag), text === undefined ? { className } : { className, textContent: text })

/**
 * The book's cover, or its title on a blank cover when Hardcover has none.
 * @param {Book} book The book.
 * @returns {HTMLElement} The cover.
 */
const coverOf = (book: Book): HTMLElement => {
  const cover = element("div", "cover")
  cover.append(
    book.cover === undefined
      ? Object.assign(element("span", "placeholder", book.title), { title: book.title })
      : Object.assign(document.createElement("img"), {
          alt: "",
          decoding: "async",
          loading: "lazy",
          referrerPolicy: "no-referrer",
          src: book.cover,
        }),
  )
  return cover
}

/**
 * The book's title, linking to its Hardcover page when it has one.
 * @param {Book} book The book.
 * @returns {HTMLElement} The title.
 */
const titleOf = (book: Book): HTMLElement => {
  const { url } = book
  if (url === undefined) {
    return element("span", "title", book.title)
  }
  const link = Object.assign(document.createElement("a"), {
    className: "title",
    href: url,
    rel: "noopener noreferrer",
    target: "_blank",
    textContent: book.title,
  })
  link.addEventListener("click", (event) => {
    event.preventDefault()
    openLink(url)
  })
  return link
}

/**
 * A rating as stars, such as `★★★★½`.
 * @param {number} rating Hardcover's rating, 0.5 to 5.
 * @returns {string} The stars.
 */
const stars = (rating: number): string => `${"★".repeat(Math.floor(rating))}${rating % WHOLE_STAR >= HALF_STAR ? "½" : ""}`

/**
 * The book's status and rating.
 * @param {Book} book The book.
 * @returns {ReadonlyArray<HTMLElement>} The line, or nothing when the book has neither.
 */
const detailsOf = (book: Book): ReadonlyArray<HTMLElement> => {
  const parts = [
    ...(book.status === undefined ? [] : [element("span", "status", book.status)]),
    ...(book.rating === undefined
      ? []
      : [Object.assign(element("span", "rating", stars(book.rating)), { title: `Rated ${book.rating} of 5` })]),
  ]
  if (parts.length === EMPTY) {
    return []
  }
  const details = element("p", "details")
  details.append(...parts)
  return [details]
}

/**
 * The open reading session's progress: a bar when the book's length is known, and a label.
 * @param {Book} book The book.
 * @returns {HTMLElement} The progress.
 */
const progressOf = (book: Book): HTMLElement => {
  const progress = element("div", "progress")
  const fraction = book.progress?.fraction
  if (fraction !== undefined) {
    const bar = element("div", "bar")
    const fill = element("span", "fill")
    fill.style.width = `${fraction * PERCENT}%`
    bar.append(fill)
    progress.append(bar)
  }
  progress.append(element("span", "label", book.progress?.label ?? "No progress yet"))
  return progress
}

/**
 * One book on the shelf.
 * @param {Book} book The book.
 * @param {Shelf["layout"]} layout The shelf's layout; lists show reading progress.
 * @returns {HTMLElement} The list item.
 */
const itemOf = (book: Book, layout: Shelf["layout"]): HTMLElement => {
  const info = element("div", "info")
  info.append(
    titleOf(book),
    ...(book.authors === "" ? [] : [element("p", "authors", book.authors)]),
    ...detailsOf(book),
    ...(layout === "list" ? [progressOf(book)] : []),
  )
  const item = element("li", "book")
  item.append(coverOf(book), info)
  return item
}

/**
 * Replaces the view's content with a shelf.
 * @param {HTMLElement} root The view's root element.
 * @param {Shelf} shelf The shelf.
 */
const renderShelf = (root: HTMLElement, shelf: Shelf): void => {
  const header = element("header", "")
  header.append(element("h1", "", shelf.heading), element("span", "count", shelf.count))
  if (shelf.books.length === EMPTY) {
    root.replaceChildren(header, element("p", "message", "No books here yet."))
    return
  }
  const list = element("ol", `shelf ${shelf.layout}`)
  list.append(...shelf.books.map((book) => itemOf(book, shelf.layout)))
  root.replaceChildren(header, list)
}

/**
 * Replaces the view's content with a message.
 * @param {HTMLElement} root The view's root element.
 * @param {string} message The message.
 */
const renderMessage = (root: HTMLElement, message: string): void => {
  root.replaceChildren(element("p", "message", message))
}

export { renderMessage, renderShelf }
