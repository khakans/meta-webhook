# Meta Webhook Gateway

Durable Meta webhook ingress and broadcaster for WhatsApp, Instagram, and Facebook Messenger. The API verifies Meta signatures and commits events plus delivery jobs to PostgreSQL before returning `200`. A separate worker forwards events with bounded retries and dead-letter status.

## Runtime flow

```text
Meta -> POST /hooks/meta/{provider}/{publicKey}
     -> verify X-Hub-Signature-256 against the raw body
     -> scope each Meta entry/change
     -> store WebhookEvent + one Delivery per matching active destination atomically
     -> 200

Worker -> claim deliveries with FOR UPDATE SKIP LOCKED
       -> POST scoped Meta payload to each destination
       -> delivered / retry / dead
```

Every accepted WhatsApp, Instagram, or Facebook Messenger event is broadcast to all active destinations with the same `type`. Each Meta entry/change is scoped before delivery so downstream receivers get the smallest relevant payload.

## Local setup

Requirements: Bun 1.3+, PostgreSQL, and optionally Docker Desktop.

```bash
bun install
cp .env.example .env
docker compose up -d
bun run db:generate
bun run db:deploy
bun run build
```

Generate the encryption key with `openssl rand -base64 32`. Replace `ADMIN_API_KEY` with a long random value.

Run the API and worker in separate terminals:

```bash
bun run start:prod
bun run start:worker
```

When deploying a new build under systemd, restart **both** the API and worker
services. Updating `dist/` alone leaves the worker running its previous code:

```bash
sudo systemctl restart meta-webhook.service meta-webhook-worker.service
systemctl is-active meta-webhook.service meta-webhook-worker.service
```

Development commands:

```bash
bun run start:dev
bun run worker:dev
bun run test
bun run lint
```

## Bootstrap configuration

All management calls require `X-Admin-Api-Key`.

Create one endpoint per Meta App/provider combination:

```http
POST /v1/admin/endpoints
X-Admin-Api-Key: <ADMIN_API_KEY>
Content-Type: application/json

{
  "name":"Meta WhatsApp",
  "provider":"whatsapp",
  "verifyToken":"the-token-entered-in-meta",
  "appSecret":"the-meta-app-secret"
}
```

For Instagram use `"provider":"instagram"`; for Facebook Messenger use `"provider":"facebook"`. The response contains `callbackPath`, for example:

```text
/hooks/meta/whatsapp/88c03d5e-...
/hooks/meta/instagram/a99d82aa-...
/hooks/meta/facebook/a77d82aa-...
```

Create a destination for WhatsApp, Instagram, or Facebook Messenger:

```http
POST /v1/admin/destinations

{
  "type":"whatsapp",
  "name":"chat-ai",
  "url":"https://chat-ai.example.com/webhook/whatsapp",
  "timeoutMs":10000
}
```

Supported destination types are `whatsapp`, `instagram`, and `facebook`. Add more destinations by repeating the request; each webhook is sent to every active destination whose type matches its provider.

## Instagram cutover

1. Create an active Instagram endpoint and destination. For `chat-ai`, set the destination URL to its `/webhook/instagram` route. Set the endpoint's `appSecret` to the **Instagram App Secret** used by `chat-ai` as `INSTAGRAM_APP_SECRET`; the Facebook Business app secret is a separate credential. The gateway uses this secret both to verify Meta's incoming signature and to sign the scoped payload sent to `chat-ai`. Check `GET /v1/admin/endpoints` for the endpoint's `callbackPath` and `GET /v1/admin/destinations` for an active destination with `type: "instagram"`.
2. Start the API and worker, and check `GET /health/ready` on the public gateway host. Configure the Instagram webhook callback in Meta to `https://<gateway-host><callbackPath>` with the endpoint's verify token; subscribe to the Instagram fields used by the application. Meta's callback verification GET does not create an event.
3. Send a real Instagram event. `GET /v1/admin/events` should contain it, then `GET /v1/admin/deliveries` should show a delivery that reaches `DELIVERED`. If events stay empty, inspect the callback URL and gateway HTTP response: unknown or inactive endpoint returns 404, and a bad signature or unexpected `object` returns 401. A successful Meta verification GET only confirms the verify token; it does not test `appSecret`. If events appear but deliveries stay empty, check that the Instagram destination is active. If deliveries return 403, confirm that the running worker sends `X-Hub-Signature-256` and was restarted after the latest build.

The Instagram endpoint accepts one `object: "instagram"` notification or an array of them, as shown in [Meta's Instagram webhook examples](https://developers.facebook.com/documentation/instagram-platform/webhooks/examples). It splits arrays into individual signed deliveries for the application. This endpoint rejects `object: "page"`.

## Facebook Messenger

Create an endpoint with `"provider":"facebook"` and a destination with `"type":"facebook"`. Configure the Meta callback URL to:

```text
/hooks/meta/facebook/<publicKey>
```

The Messenger endpoint accepts `object: "page"` payloads and scopes each `entry` before delivery. The forwarded payload retains the original `messaging` or `standby` events for that Page entry. Configure the Page subscription fields and verify the callback using the endpoint's `verifyToken`.

## Delivery contract

Destinations receive the original scoped Meta JSON with these headers:

```text
X-Webhook-Provider
X-Webhook-Event-Id
X-Webhook-Delivery-Id
X-Webhook-Timestamp
X-Webhook-Signature: v1=<hex-hmac>   # when a signingSecret is configured
X-Hub-Signature-256: sha256=<hex-hmac> # signed with the Meta app secret for the scoped body
```

The destination signature is:

```text
HMAC-SHA256(signingSecret, timestamp + "." + rawBody)
```

The forwarded body may differ from Meta's original request when a notification contains multiple entries or changes. The gateway verifies Meta's original signature, then signs each forwarded body with the endpoint's Meta app secret so existing receivers that verify `X-Hub-Signature-256` can accept it.

Delivery behavior:

- HTTP `2xx`: delivered
- HTTP `408`, `429`, `5xx`, timeout, or network error: exponential retry with jitter
- Other HTTP responses: dead-letter
- Default maximum attempts: 8
- Redirects are not followed
- Duplicate Meta payloads do not create duplicate deliveries

List events and deliveries:

```text
GET /v1/admin/events?limit=50
GET /v1/admin/deliveries?limit=50
POST /v1/admin/deliveries/<id>/replay
```

Activate or deactivate configuration:

```http
PATCH /v1/admin/{endpoints|destinations}/<id>/active

{"isActive":false}
```

## Destination security

Private, loopback, link-local, and reserved destination addresses are blocked by default. Internal services must be explicitly listed in `DESTINATION_HOST_ALLOWLIST`; HTTP destinations additionally require `ALLOW_HTTP_DESTINATIONS=true`.

Endpoint verify tokens, Meta app secrets, destination signing secrets, and custom headers are encrypted with AES-256-GCM. Secret values are never returned by management APIs.

For the zero-code `chat-ai` integration, restrict its public `/webhook/whatsapp` or `/webhook/facebook` route at the reverse proxy so only the gateway can call it. Disable migrated WhatsApp/Instagram forwarders in `chat-ai` to avoid duplicate forwarding.

## Health

```text
GET /health/live
GET /health/ready
```

`ready` verifies PostgreSQL connectivity.
