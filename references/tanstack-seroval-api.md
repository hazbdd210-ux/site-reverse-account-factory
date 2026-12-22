# TanStack Start server functions + Seroval JSON wire format

Modern TanStack Start apps (seen on nanobanana3ai.cloud) do **not** expose
plain `/api/...` JSON for most features. The browser calls "server functions":

```
/_serverFn/<sha256-hex-id>
```

The id is a content hash baked into the client bundle. Calls are ordinary
HTTP requests but bodies are **Seroval JSON trees**, not plain JSON.

## Discovering endpoints from the bundle

1. `GET /` and keep the HTML; list `<script type="module" src="/assets/...">`
   and any preload links.
2. Download the JS chunks (the page chunk, plus route chunks such as
   `generate-*.js` / `login-*.js`). Re-download after site updates — hashes
   change with each deploy.
3. Grep the chunks for:
   - `"/_serverFn/"` (none needed if helpers are minified)
   - `handler(n("<64-hex>"))` — maps each hash; nearby `o({method:"POST"})` or
     `o({method:"GET"})` gives the HTTP method.
   - schema definitions (`zod`/`valibot` style): `object({...})`, field names,
     enums, regexes, defaults, `superRefine` rules.
   - endpoint strings: `"/api/..."`, `"fetch(\"/api/..."`.
4. In the page chunk find the call site of each server fn to learn the exact
   argument wrapper: usually `fn({data: {...}})`; GET payloads are sent as
   `?payload=<urlencoded JSON>`.

## Request format

The client serializes `{data: <args>}` with `seroval.toJSON` then
`JSON.stringify`:

```
POST /_serverFn/<id>
content-type: application/json
x-tsr-serverFn: true
accept: application/x-tss-framed, application/x-ndjson, application/json
Origin: https://site
Referer: https://site/<page>
Sec-Fetch-Site: same-origin

{"t": <root node>, "f": 127, "m": []}
```

For `GET` server functions (e.g. status polling, credit table):

```
GET /_serverFn/<id>?payload=<urllib.parse.urlencode({"payload": json_text})>
```

(same headers, no body; `URLSearchParams`-style `+` encoding for spaces is
fine). The server decodes `payload` with `JSON.parse` plus its URL parser.

## Response format

Header `x-tss-serialized: true`; body is a **bare root node** (not wrapped in
`{t,f,m}`), normally an object with keys `result`, `error`, `context`:

```json
{"t":10,"i":0,"p":{"k":["result","error","context"],"v":[
  {"t":10,"i":1,"p":{"k":["historyId"],"v":[{"t":1,"s":"abc"}]},"o":0},
  {"t":2,"s":1},
  {"t":10,"i":2,"p":{"k":[],"v":[]},"o":0}
]},"o":0}
```

- `error` is `null`/undefined (`{"t":2,"s":0}` / `{"t":2,"s":1}`) on success.
- Errors are plugin nodes: `{"t":25,"i":1,"s":{"message":{"t":1,"s":"CODE:details"}},"c":"$TSR/Error"}`.
  HTTP status is still 200. Extract `s.message` and surface the leading
  `UPPER_SNAKE_CODE`.
- Zod validation failures arrive as the same `$TSR/Error` with a JSON array
  string message (`[{"expected":"string","code":"invalid_type","path":["prompt"],...}]`).

## Seroval node tags (JSON mode)

| tag | meaning | fields |
|---|---|---|
| 0 | number | `s` |
| 1 | string | `s` (escaped like JS: `\\ \" \n \r \b \t \f \x3C`; also `\u2028/\u2029`) |
| 2 | constants | `s`: 0=null,1=undefined,2=true,3=false,4=-0,5=Inf,6=-Inf,7=NaN |
| 3 | bigint | `s` decimal string |
| 4 | reference | `i` = earlier node id |
| 5 | Date | `i`, `s` = epoch ms |
| 6 | RegExp | `i`, `c` source, `m` flags |
| 7 | Set | `i`, `a` nodes |
| 8 | Map | `i`, `e:{k:[],v:[]}` |
| 9 | Array | `i`, `a:[nodes]`, `o` flags |
| 10 | Object | `i`, `p:{k:[keys],v:[nodes]}`, `o` |
| 11 | null-prototype Object | same as 10 |
| 13 | Error | `i`, `s`: ctor index (0 Error,1 Eval,2 Range,3 Ref,4 Syntax,5 Type,6 URI), `m` message, `p` props |
| 25 | Plugin | `i`, `c` tag (e.g. `$TSR/Error`), `s` payload (often `{"message": <node>}`) |

Only containers (array/object) and some special nodes get ids; ids are
sequential pre-order. A Python encoder only needs 0/1/2/9/10 plus the exact
string escaping; a decoder handles 0,1,2,3,4,5,6,7,8,9,10,11,13,14,25.
`Nanobanana3ai_auto_accounts/seroval_codec.py` is a verified implementation
(encoded trees matched `seroval.toJSON` byte-for-byte for test payloads).

## Typical app features built on this

- **Uploads** stay plain HTTP: e.g. `POST /api/generate/reference-images`
  multipart with field `model` and repeated `files`; returns `{"ids":[...]}`
  (pass as `referenceFileIds` in the server fn call). Error codes:
  `too_large`, `not_an_image`, `empty_file`, `reference_unreadable`.
- **Quotes**: `quotedCredits` is computed client-side from a live table
  (`getLiveCreditTable` GET fn) and validated server-side; a stale quote
  returns `QUOTE_CHANGED:<newPrice>` and nothing is charged.
- **Free trials**: `getMyModelTrial` GET fn returns
  `{enabled, model, remaining, maxReferences, reason}`; client sends
  `freeTrial: true` only when eligible (`model` matches, `1k`, 1 image,
  references <= maxReferences). Verify with the response (`creditsUsed: 0`).
- **Async jobs**: POST fn returns `{historyId, workflowInstanceId, ...}`;
  poll a GET fn every ~3s (timeout ~300s) until `status == "completed"` with
  `outputUrl`, or `failed` with `errorMessage`.
- **Downloads**: result URLs can be relative (`/api/storage/file?key=...`) and
  may require the session Cookie **and** a `Referer` header; send both for
  same-origin URLs, never for external CDNs. Determine file extension from
  the `key` query param.
- **Attempt metadata**: optional `attempt:{source,path,lang,preset,entry}`
  and `requestId` (uuid) are accepted by the schema; `mode:"image-to-image"`
  is set whenever references are present.

## Practical notes

- Server fn calls are plain `urllib`/`requests` with the session cookie —
  no browser or captcha needed after sign-in.
- POST responses can also be framed/streamed if `content-type` is
  `application/x-tss-framed`; for plain JSON `x-tss-serialized` handling is
  enough. Always check the `content-type`.
- Keep all ids/hashes in constants at the top of the module with a comment
  saying they come from the client bundle and can change on redeploy.
- Test read-only GET fns first (credit table, trial, status with a bogus id →
  `"Generation not found"` proves decoding works without spending credits).
- Live-test generation on the free trial first, then paid calls; assert the
  returned `creditsUsed` / balance change.
