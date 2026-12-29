// Lint rules: Cloudflare's preset with its type-aware rules, oxlint's correctness rules, and Effect's presets, all as errors.
// One rule is off; see the comment on it.
import cloudflare from "@cloudflare/oxlint-config"
import { defineConfig } from "oxlint"
import { presets } from "@effect/tsgo/oxlint-presets"

export default defineConfig({
  categories: { correctness: "error" },
  env: cloudflare.env,
  extends: [cloudflare, presets.strict, presets.correctness, presets.antipattern, presets.effectNative, presets.style],
  globals: { Astro: "readonly" },
  ignorePatterns: cloudflare.ignorePatterns,
  options: { ...cloudflare.options, denyWarnings: true, typeAware: true },
  rules: {
    // In none of the presets above.
    "effecttsgo/api-stability-leak": "error",
    "effecttsgo/prefer-schema-over-json": "error",
    // Effect's unstable modules (platform services, AI, HTTP) are used on purpose, and have no stable equivalent.
    // The effect version is pinned exactly, so their breaking changes arrive only with an upgrade that `mise run check` covers.
    "effecttsgo/unstable-api-usage": "off",
  },
})
