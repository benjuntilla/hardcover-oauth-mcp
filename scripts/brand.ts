/**
 * Draws the site's icons and the repository's social preview from the book model in scripts/brand:
 *   mise run brand
 */
import { Array as Arr, Effect, FileSystem, Path, pipe } from "effect"
import type { BadArgument, PlatformError } from "effect/PlatformError"
import { BunRuntime, BunServices } from "@effect/platform-bun"
import { FONT_FILES, SOCIAL_WIDTH, socialPreview } from "#root/scripts/brand/social.ts"
import { ico, png } from "#root/scripts/brand/raster.ts"
import type { Lettering } from "#root/scripts/brand/lettering.ts"
import type { Scope } from "effect"
import { ScriptError } from "#root/scripts/script-io.ts"
import { decompress } from "woff2-encoder"
import { makeLettering } from "#root/scripts/brand/lettering.ts"
import { tile } from "#root/scripts/brand/drawing.ts"

interface Output {
  readonly bytes: Uint8Array
  readonly file: string
}

const HERSHEY_SANS = "hersheytext/svg_fonts/HersheySans1.svg"
const PIXELS = { appleTouch: 180, icon: 512, large: 48, medium: 32, small: 16 } as const
const NO_FONTS: ReadonlyArray<string> = []

const icons = (lettering: Lettering): ReadonlyArray<Output> => {
  const bold = tile({ grid: false, lettering, level: "bold" })
  const icon = tile({ grid: true, lettering, level: "icon" })
  const favicons = pipe(
    [PIXELS.small, PIXELS.medium, PIXELS.large],
    Arr.map((size) => ({ png: png({ fontFiles: NO_FONTS, svg: bold, width: size }), size })),
  )
  return [
    { bytes: new TextEncoder().encode(bold), file: "site/public/favicon.svg" },
    { bytes: ico(favicons), file: "site/public/favicon.ico" },
    { bytes: png({ fontFiles: NO_FONTS, svg: bold, width: PIXELS.large }), file: "site/public/icon-48.png" },
    { bytes: png({ fontFiles: NO_FONTS, svg: icon, width: PIXELS.icon }), file: "site/public/icon-512.png" },
    { bytes: png({ fontFiles: NO_FONTS, svg: icon, width: PIXELS.appleTouch }), file: "site/public/apple-touch-icon.png" },
  ]
}

const decodeFont = (
  directory: string,
  specifier: string,
): Effect.Effect<string, BadArgument | PlatformError | ScriptError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* decode() {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const source = yield* path.fromFileUrl(new URL(import.meta.resolve(specifier)))
    const woff2 = yield* fs.readFile(source)
    const sfnt = yield* Effect.tryPromise({
      catch: (cause) => ScriptError.make({ cause, message: `Could not decode ${specifier}` }),
      try: () => decompress(woff2),
    })
    const file = path.join(directory, `${path.basename(source, ".woff2")}.ttf`)
    yield* fs.writeFile(file, sfnt)
    return file
  })

// Resvg reads only TrueType and OpenType files, so the WOFF2 fonts are decoded into a directory that lasts as long as the scope.
const decodeFonts = (
  specifiers: ReadonlyArray<string>,
): Effect.Effect<ReadonlyArray<string>, BadArgument | PlatformError | ScriptError, FileSystem.FileSystem | Path.Path | Scope.Scope> =>
  Effect.gen(function* decodeAll() {
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "brand-fonts-" })
    return yield* pipe(
      specifiers,
      Effect.forEach((specifier) => decodeFont(directory, specifier), { concurrency: 1 }),
    )
  })

const draw = Effect.gen(function* draw() {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* path.fromFileUrl(new URL("..", import.meta.url))
  const hersheySans = yield* path.fromFileUrl(new URL(import.meta.resolve(HERSHEY_SANS)))
  const fontSvg = yield* fs.readFileString(hersheySans)
  const lettering = makeLettering(fontSvg)
  const fontFiles = yield* decodeFonts(FONT_FILES)
  const social = { bytes: png({ fontFiles, svg: socialPreview(lettering), width: SOCIAL_WIDTH }), file: ".github/social-preview.png" }
  const outputs = Arr.append(icons(lettering), social)
  yield* pipe(
    outputs,
    Effect.forEach(({ bytes, file }) => fs.writeFile(path.join(root, file), bytes), { concurrency: 1 }),
  )
  yield* Effect.logInfo(
    `Drew ${pipe(
      outputs,
      Arr.map(({ file }) => file),
      Arr.join(", "),
    )}`,
  )
})

if (import.meta.main) {
  BunRuntime.runMain(Effect.scoped(draw).pipe(Effect.provide(BunServices.layer)))
}
