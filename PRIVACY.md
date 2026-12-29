<!-- toc -->

# Privacy

This notice covers the public instance at **hardcover.benjuntilla.com**, a Model Context Protocol (MCP) server run by Ben Juntilla. If you run your own copy, edit this file; it's what your deployment shows at `/privacy`.

## Data collected

The server stores no book data. Your library, reviews, lists, and everything else you ask for pass straight through from Hardcover to your MCP client.

You sign in on Hardcover's own site, so your password never reaches this server.

There are no ads or trackers. The server does measure some use: it logs which Hardcover API fields clients ask for when they write their own GraphQL (see **Logs** below). The pages run no scripts and load nothing from other sites.

- **Your connection.** When you connect an MCP client, the server keeps your Hardcover access and refresh tokens, user id, and username. It also notes when you connected and when you last used the connection. These live in a Cloudflare Durable Object dedicated to that connection and never reach your MCP client.
- **The authorization grant.** Cloudflare KV holds the grant your MCP client received. A pseudonym of your Hardcover user id names it. It has your username, the permissions you approved, and hashes of the client's tokens. It also holds your user id, Supporter status, and librarian roles, encrypted with the client's token.
- **MCP client registrations.** The name, website, and redirect addresses an MCP client registers with.
- **Cookies.** The consent page sets cookies that tie the sign-in to your browser and remember which apps you already approved here.
- **Logs.** Cloudflare records request logs and traces for this server. They include your IP address and country, and each request's address (without its query string), method, status, timing, and errors. They also include request headers, such as your MCP client's name and the tool it called. Cloudflare redacts the authorization and cookie headers. The logs leave out responses and tokens, and everything in the request body except the GraphQL details below. Traces name the stored records each request uses, which carry only the pseudonym. Cloudflare's error tracking groups unexpected errors, without their request data.
  - **GraphQL your client writes.** Four tools let your client write its own GraphQL: `hardcover_query`, `hardcover_mutate`, `hardcover_delete`, and `hardcover_catalog_edit`. For each call to one, the server logs the tool and whether it was a query or a mutation. It also logs the top-level Hardcover fields the call asked for (such as `user_books`), and whether it worked or what kind of error it got. This shows the operator which tools to add. The server doesn't log anything else your client wrote, such as search text, ids, or reviews, or what Hardcover answered. If your client asks for a field that isn't in Hardcover's published API, the server logs that this happened, but not the name. The line itself has no name, user id, or IP address. But Cloudflare's logs can link it to the entry for the same request, which has your IP address.
- **Rate limits.** The server counts requests per IP address and per Hardcover account, without saving the counts. When Hardcover limits your account, the server saves which limit ran out and when it resets, under the pseudonym. It deletes that once the limit resets.

## Sharing

Only the operator can see this data, through the Cloudflare account that hosts the server. The operator doesn't sell or share any of it. Hardcover sees your requests as coming from this app, under the permissions you approved.

## Retention

- After **150 days** without use, the server revokes a connection at Hardcover and deletes it.
- A daily job purges expired grants and tokens from KV.
- Cloudflare keeps logs for up to 7 days.

## Your choices

- **Pick permissions** on the consent page. Your client doesn't see tools that need a permission you didn't grant.
- **Disconnect** any time from Hardcover under **Account → API → Authorized apps**. The server deletes your connection the next time your client uses it, or after 150 days if it never does. Your client then has to sign in again.
- **Ask** the operator for a copy of what the server holds about you, or to delete it, through the contact below.

## Contact

Email [ben@benjuntilla.com](mailto:ben@benjuntilla.com).
