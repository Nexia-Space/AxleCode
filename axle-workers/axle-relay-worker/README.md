# axle-relay-worker

Cloudflare Worker that connects an Axle desktop daemon to the phone app without a
LAN address. One Durable Object per environment holds the daemon socket and fans
phone HTTP and WebSocket traffic through it.

## Routes

| Route | Purpose |
| --- | --- |
| `GET /health` | Liveness probe |
| `GET /v1/relay/daemon` | Daemon dial-out (WebSocket upgrade, `environment` token) |
| `ANY /v1/relay/e/:environmentId/*` | Phone HTTP through the daemon (`client` token) |
| `GET /v1/relay/e/:environmentId/ws` | Phone WebSocket through the daemon (`client` token) |

Tokens are EdDSA JWTs signed by the environment key. The protected header carries
the public JWK (`kty: OKP`, `crv: Ed25519`) and the payload carries `v`, `aud`,
`role`, `environmentId`, `iat`, and `exp`. The first daemon connection pins the
JWK per environment; client tokens must be signed by that same pinned key.
Send tokens as `X-Relay-Token`, `?token=`, or the `relay-token.<token>` WebSocket
subprotocol. The relay token is stripped before traffic reaches the daemon, so
the phone's own `Authorization` header passes through untouched.

## Wire protocol

Daemon and relay exchange binary frames: one byte type, four byte big-endian
channel, then payload.

| Type | Name | Payload |
| --- | --- | --- |
| 1 | openRequest | JSON `{ method, path, headers }` |
| 2 | openResponse | JSON `{ status, statusText, headers }` |
| 3 | data | raw bytes |
| 4 | end | empty |
| 5 | close | JSON `{ reason }` |
| 6 | wsOpen | JSON `{ path, headers }` |
| 7 | wsOpenOk | empty |
| 8 | wsOpenError | JSON `{ message }` |
| 9 | ping | empty |
| 10 | pong | empty |
| 11 | text | UTF-8 WebSocket text frame |

## Local development

```sh
pnpm install          # or npm install, for wrangler
node --test src/*.test.js
wrangler dev
```

There is no relay signing secret. The desktop daemon signs its own environment
token with the environment key pair it already stores, and issues short-lived
client tokens for pairing codes. Deploy with `wrangler deploy`.

The daemon reconnects with exponential backoff and heartbeats every 30s.
