import type { JsonObject } from "#views/shared/json.ts"
import { objectAt } from "#views/shared/json.ts"

/**
 * Apply the host's initial theme or a partial update without loading external stylesheets.
 * @param {JsonObject} context The host context.
 */
const applyHostContext = (context: JsonObject): void => {
  const { style } = document.documentElement
  if (context.theme === "dark" || context.theme === "light") {
    style.colorScheme = context.theme
  }
  const variables = objectAt(objectAt(context, "styles"), "variables")
  for (const [name, value] of Object.entries(variables)) {
    if (name.startsWith("--") && typeof value === "string") {
      style.setProperty(name, value)
    }
  }
}

export { applyHostContext }
