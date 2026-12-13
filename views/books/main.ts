/** The books view: covers, authors, status, rating, and reading progress for the library tools' results. */
import { isFailure, shelfOf } from "#views/books/shelf.ts"
import { renderMessage, renderShelf } from "#views/books/render.ts"
import type { JsonObject } from "#views/shared/json.ts"
import { applyHostContext } from "#views/shared/theme.ts"
import { connect } from "#views/shared/bridge.ts"

const ROOT_ID = "view"

const root = document.querySelector<HTMLElement>(`#${ROOT_ID}`) ?? document.body
let input: JsonObject = {}

connect({
  onHostContext: applyHostContext,
  onToolInput: (args) => {
    input = args
  },
  onToolResult: (result) => {
    if (isFailure(result)) {
      renderMessage(root, "Hardcover didn't return any books.")
      return
    }
    renderShelf(root, shelfOf({ input, result: result.structuredContent }))
  },
})
