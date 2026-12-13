/**
 * Bundles each MCP Apps view in views/ (its index.html and main.ts) into one self-contained HTML document, since hosts
 * render views from the HTML alone, and writes them to src/generated/views.json for the Worker to serve:
 *   mise run views:build
 */
import { Array as Arr, Effect, Option, Order, Record as Rec, String as Str, pipe } from "effect"
import { ScriptError, readText, writeText } from "#root/scripts/script-io.ts"

const VIEWS_DIR = new URL("../views/", import.meta.url)
const VIEWS_JSON = new URL("../src/generated/views.json", import.meta.url)
const VIEW_TEMPLATE = "/index.html"
const SCRIPT_MARK = "<!-- view script -->"
/** Sequences that would end the inline script early or change how HTML parses it; `\x3C` is `<` inside JS strings. */
const SCRIPT_BREAKERS = /<(?<rest>\/script|!--)/giv
const UP_TO_DATE = "src/generated/views.json is up to date"
const UPDATED = "Rebuilt src/generated/views.json"

/** Each directory under views/ with an index.html is a view, named after the directory. */
const viewNames: Effect.Effect<ReadonlyArray<string>, ScriptError> = Effect.tryPromise({
  catch: (cause) => ScriptError.make({ cause, message: "Could not list views/" }),
  try: () => Array.fromAsync(new Bun.Glob(`*${VIEW_TEMPLATE}`).scan({ cwd: VIEWS_DIR.pathname })),
}).pipe(Effect.map((paths) => pipe(paths, Arr.map(Str.replace(VIEW_TEMPLATE, "")), Arr.sortBy(Order.String))))

/**
 * Bundles a view's script for browsers, minified.
 * @param {string} name The view.
 * @returns {Effect.Effect<string, ScriptError>} The script.
 */
const bundle = (name: string): Effect.Effect<string, ScriptError> =>
  Effect.tryPromise({
    catch: (cause) => ScriptError.make({ cause, message: `Could not bundle views/${name}/main.ts` }),
    try: () => Bun.build({ entrypoints: [new URL(`${name}/main.ts`, VIEWS_DIR).pathname], format: "esm", minify: true, target: "browser" }),
  }).pipe(
    Effect.flatMap((built) =>
      Option.match(built.success ? Arr.head(built.outputs) : Option.none(), {
        onNone: () => Effect.fail(ScriptError.make({ cause: built.logs, message: `views/${name}/main.ts did not bundle` })),
        onSome: (output) => Effect.promise(() => output.text()),
      }),
    ),
  )

/**
 * One view as a single document: its index.html with the bundled script inline.
 * @param {string} name The view.
 * @returns {Effect.Effect<string, ScriptError>} The document.
 */
const buildView = (name: string): Effect.Effect<string, ScriptError> =>
  Effect.gen(function* inlineScript() {
    const template = yield* readText(new URL(`${name}${VIEW_TEMPLATE}`, VIEWS_DIR))
    const script = yield* bundle(name)
    const inline = script.replaceAll(SCRIPT_BREAKERS, String.raw`\x3C$<rest>`).trim()
    return template.replace(SCRIPT_MARK, () => `<script type="module">${inline}</script>`)
  })

/** Every view's document by name, as src/generated/views.json holds them. */
const buildViews: Effect.Effect<string, ScriptError> = viewNames.pipe(
  Effect.flatMap(Effect.forEach((name) => Effect.map(buildView(name), (html) => [name, html] as const))),
  Effect.map((entries) => `${JSON.stringify(Rec.fromEntries(entries))}\n`),
)

const writeViews = Effect.gen(function* writeViews() {
  const built = yield* buildViews
  const current = yield* readText(VIEWS_JSON).pipe(Effect.orElseSucceed(() => ""))
  if (built !== current) {
    yield* writeText({ text: built, url: VIEWS_JSON })
  }
  yield* Effect.logInfo(built === current ? UP_TO_DATE : UPDATED)
})

if (import.meta.main) {
  Effect.runFork(writeViews)
}

export { VIEWS_JSON, buildViews }
