/**
 * The Effect services this Worker runs with: Effect's fetch client and Web Crypto. One runtime per
 * isolate serves the Worker's handlers, the Durable Object, and the GraphQL executors.
 */
import { Digest, SecureRandom } from "effect/crypto"
import { Effect, Layer, ManagedRuntime, Tracer } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"

/**
 * Sends each request with the `fetch` that is current, as a plain `fetch()` call would; Effect's
 * fetch client on its own keeps the first one it sees.
 * @param {HttpClient.HttpClient} client Effect's fetch client.
 * @returns {HttpClient.HttpClient} The client.
 */
const withCurrentFetch = (client: HttpClient.HttpClient): HttpClient.HttpClient =>
  HttpClient.transformResponse(client, (response) => Effect.provideService(response, FetchHttpClient.Fetch, globalThis.fetch))

/** Effect's fetch client, without trace headers. */
const Http: Layer.Layer<HttpClient.HttpClient> = HttpClient.HttpClient.pipe(
  Effect.service,
  Effect.map(withCurrentFetch),
  Layer.effect(HttpClient.HttpClient),
  Layer.provide(FetchHttpClient.layer),
  Layer.merge(Layer.succeed(Tracer.DisablePropagation, true)),
)

/** Effect's random values and digests, on the Web Crypto API that Workers provide. */
const WebCrypto: Layer.Layer<Digest.Digest | SecureRandom.SecureRandom> = Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto)

/** The runtime, built on first use. */
const platform: ManagedRuntime.ManagedRuntime<Digest.Digest | HttpClient.HttpClient | SecureRandom.SecureRandom, never> = Http.pipe(
  Layer.merge(WebCrypto),
  ManagedRuntime.make,
)

/**
 * Application module, not a public API.
 * @internal
 */
export { platform }
