/**
 * MCP Apps (the `io.modelcontextprotocol/ui` extension): views that hosts render in the chat for a tool's result. Each
 * is a `ui://` resource holding an HTML document built from views/ (`mise run views:build`), and a tool opts in with
 * `view` in `hardcoverTool()`. Hosts without the extension ignore both and show the tool's text result.
 */
import { Effect } from "effect"
import type { McpSchema } from "effect/ai"
import { McpServer } from "effect/ai"
import views from "#root/src/generated/views.json" with { type: "json" }

const UI_EXTENSION = "io.modelcontextprotocol/ui"
const VIEW_MIME_TYPE = "text/html;profile=mcp-app"

/** Where Hardcover serves cover images; views load nothing else from outside their own document. */
const COVER_ORIGIN = "https://assets.hardcover.app"

/** The books view: covers, authors, status, rating, and reading progress. */
const BOOKS_VIEW = "ui://hardcover/books"

/**
 * The view's document, with the sandbox policy hosts apply to it.
 * @returns {McpSchema.ReadResourceResult} The resource contents.
 */
const booksDocument = (): McpSchema.ReadResourceResult => ({
  contents: [
    {
      _meta: { ui: { csp: { resourceDomains: [COVER_ORIGIN] }, prefersBorder: true } },
      mimeType: VIEW_MIME_TYPE,
      text: views.books,
      uri: BOOKS_VIEW,
    },
  ],
})

/** Registers the views as resources. */
const ViewsLive = McpServer.resource({
  content: Effect.sync(booksDocument),
  description: "Shows library results as book covers with authors, status, rating, and reading progress.",
  mimeType: VIEW_MIME_TYPE,
  name: "Books",
  uri: BOOKS_VIEW,
})

/**
 * Application module, not a public API.
 * @internal
 */
export { BOOKS_VIEW, UI_EXTENSION, ViewsLive }
