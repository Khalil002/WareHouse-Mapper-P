# WarehouseMapper REST API (v1)

Base URL: `http://<server>:8080/api/v1`. All bodies are JSON. Errors look like:

```json
{ "error": { "code": "insufficient_stock", "message": "Area A3 only has 2 boxes of UMB-01" } }
```

## Authentication

Every endpoint except `GET /health`, `GET /auth/status`, `POST /auth/login` and `POST /auth/logout` needs a signed-in session or an API token. Without one the answer is `401 login_required`.

### People (the web app): session cookie + CSRF token

| Request | Notes |
| --- | --- |
| `POST /auth/login` `{ username, password }` | Sets the HttpOnly, `SameSite=Strict` cookie `wmp_sid` and returns `{ user, csrfToken }`. Rate limited: 5 failures per username + IP per 15 min (then `429` with `Retry-After`). |
| `GET /auth/status` | `{ user, csrfToken, demo }`. `user` is `null` when signed out. |
| `POST /auth/password` `{ current, password }` | Changes your own password and rotates the session (new cookie and CSRF token). |
| `POST /auth/logout` | Ends the session. |

Every `POST`/`PUT`/`DELETE` made with the cookie must send the session's token as `X-CSRF-Token`, and its `Origin` must match the server. Otherwise the answer is `403 csrf`. Accounts created by an admin (and a generated first admin password) carry `mustChangePassword`: until it is changed, everything except `/auth/password` answers `403 password_change_required`.

Sessions end after 12 hours idle or 7 days in total (`SESSION_IDLE_HOURS`, `SESSION_MAX_DAYS`). Only a SHA-256 hash of each session token is stored on the server.

### Integrations (ERP, scripts): API tokens

An admin creates a token in the app (menu → **API tokens**) or with `POST /tokens` `{ name, scope: "read" | "read-write" }`. The secret (`wmp_…`) is shown once; only its hash is stored. Send it as:

```
Authorization: Bearer wmp_…
```

`read` tokens may only `GET` (else `403 insufficient_scope`); an unknown or revoked token gets `401 invalid_token`. Tokens never need CSRF headers and cannot manage users or tokens. `DELETE /tokens/:id` revokes one immediately.

### Admin only

| Request | Notes |
| --- | --- |
| `GET /users`, `POST /users` `{ username, name, password, role: "admin" \| "worker" }` | New users must change the password at first sign-in. |
| `PUT /users/:id` `{ name?, role?, password? }` | A new password signs that user out everywhere. |
| `DELETE /users/:id` | The last admin and demo accounts are protected. |
| `GET /tokens`, `POST /tokens`, `DELETE /tokens/:id` | API tokens. |
| `GET /audit?limit=200` | Security log: sign-ins, failures, lockouts, account and token changes. |
| `POST /import`, `POST /reset` | Replace or wipe all data (disabled in demo mode). |

Passwords: at least 10 characters, not a common password, must not contain the username.

## Concepts

| Thing | Key | Notes |
| --- | --- | --- |
| Product | `id` (app generated, e.g. `pr_1a2b…`), `code` (user's box code, unique), `description` | Endpoints accept either `id` or `code` as `:ref`. |
| Box default | `id` | `width`, `depth`, `height` in metres. |
| Warehouse | `id` or `code` | Has `floors[]` (`id`, `level`, `name`, `height`). |
| Box area (placement) | `id`, or location code `<WAREHOUSE>-F<level>-<label>` e.g. `MAIN-F1-A3` | One product and a `boxes` count. It represents the combined volume of the boxes: footprint `width` × `depth` and position `x`,`y` (metres, top-left), box size `boxWidth`/`boxDepth`/`boxHeight`; height = boxes × box volume ÷ footprint. |
| Movement | `seq` (increasing integer), `id` | The only way box counts change. Quantities are whole **boxes**; `units = qty × unitsPerBox`. |

## Reading stock (typical ERP pulls)

| Request | Returns |
| --- | --- |
| `GET /inventory` | Every product with `boxes`, `units`, `warehouses[]` (per-warehouse counts) and `locations[]` (each area). Query: `warehouse=<id or code>`, `belowReorder=true`, `format=csv`. |
| `GET /inventory?by=warehouse` | One entry per warehouse with its product counts. `&format=csv` for a flat CSV. |
| `GET /inventory/:ref` | One product's totals and locations. |
| `GET /warehouses/:id/inventory` | How much of each product that warehouse holds. |
| `GET /search?q=umbrella` | Products ranked by code / description / barcode match, with locations; plus matching areas. |
| `GET /products`, `GET /products/:ref` | Product master. `?q=` filters, `?format=csv`. |
| `GET /placements?warehouse=MAIN` | Areas with their location `code`. `?format=csv`. |
| `GET /warehouses`, `GET /box-types` | Master data. |

Inventory responses include `revision`, `lastSeq` and `generatedAt` so you know how fresh they are.

### Incremental sync from the ledger

```
GET /movements?since=<last seq you processed>&limit=500
→ { "data": [ ...movements ], "nextSince": 1234, "hasMore": false, "lastSeq": 1234 }
```

Store `nextSince` and call again with it; repeat while `hasMore` is true. Filters: `product=<ref>`, `warehouse=<id or code>`. A movement looks like:

```json
{
  "seq": 42, "id": "mv_…", "ts": "2026-12-19T17:02:11.000Z", "type": "transfer",
  "productId": "pr_…", "productCode": "UMB-01", "qty": 4, "units": 48,
  "from": "pl_…", "fromCode": "MAIN-F1-A3", "fromWarehouseId": "wh_…",
  "to": "pl_…", "toCode": "NORTH-F1-A2", "toWarehouseId": "wh_…",
  "reference": "TR-88", "externalId": "erp-tr-88", "note": "", "user": ""
}
```

Set `WEBHOOK_URL` to be pushed `{ "event": "movements.created", "movements": [...] }` instead of polling. `GET /events` is a Server-Sent Events stream that emits `change` with the new `revision` and `lastSeq`.

## Posting stock changes

`POST /movements` with one movement, or `{ "movements": [ ... ] }` for an all-or-nothing batch.

| type | fields |
| --- | --- |
| `receipt` | `to`, `qty` > 0, product (`productId` or `code`; optional if the area already has a product) |
| `issue` | `from`, `qty` > 0 (picking, shipping) |
| `transfer` | `from`, `to`, `qty` > 0 (also between warehouses) |
| `adjustment` | `location`, `qty` (signed, not 0) (counts, damage) |

`to`, `from` and `location` take an area `id` or its location code. Optional: `reference`, `note`, `user`, `externalId`.

**Idempotency:** give each ERP line an `externalId` (or send the `Idempotency-Key` header on single posts). Posting the same `externalId` again returns the original movement with `"duplicate": true` and changes nothing.

Rules enforced: one product per area, counts never go below zero, unknown products or areas are rejected (`404`), conflicts return `409`.

An area left with 0 boxes after a movement is deleted; the movement response lists it in `removedAreas`. Movements made by a signed-in person record their username in `user`.

## Managing master data

| Method | Path | Notes |
| --- | --- | --- |
| `POST` / `PUT` / `DELETE` | `/products`, `/products/:ref` | `code` and `description` required. `id` is app owned. Delete fails while boxes are on the map. |
| `POST` / `PUT` / `DELETE` | `/box-types`, `/box-types/:id` | |
| `POST` / `PUT` / `DELETE` | `/warehouses`, `/warehouses/:id` | `DELETE …?force=true` when it still holds boxes (logged as adjustments). |
| `POST` / `DELETE` | `/warehouses/:id/floors`, `/warehouses/:id/floors/:floorId` | Same `force` rule. |
| `POST` / `PUT` / `DELETE` | `/placements`, `/placements/:id` | `POST` takes `warehouseId`, `floorId`, `boxTypeId`, `x`, `y`, optional `width`/`depth` (auto-sized when omitted), `productId` and `quantity` (posted as a receipt). `PUT` cannot change `boxes` (use movements). |
| `POST` | `/placements/move` | Moves several areas at once: `{ "moves": [{ "id", "x", "y" }] }`. If one is invalid, none move. |

## Export and import

- `GET /export` → full JSON snapshot (`format: "warehousemapper.snapshot"`, `schemaVersion: 3`) with products, box defaults, warehouses, areas, inventory, per-warehouse inventory and the full ledger.
- `GET /export?format=csv&dataset=<inventory|warehouse-inventory|locations|products|movements>` → CSV (RFC 4180, UTF-8).
- `POST /import` with a snapshot → replaces all data. The ledger is replayed and checked, so an inconsistent file is rejected.
- `POST /import/stock` with `{ "csv": "<text>", "defaultWarehouse": "MAIN" }` (or `{ "rows": [{ "code", "description", "quantity", "warehouse", "unitsPerBox"?, "box"? }] }`) → adds stock from a CSV. Columns: Product Code, Product Description, Quantity (boxes), Warehouse (code or name); optional Units per Box and Box (a box default's name). Comma, semicolon or tab separated, header row required; Spanish headers work too. Every row is checked first and the whole file is rejected with `Line N:` errors if any row is bad. Missing products are created. Boxes are posted as receipts (reference `CSV IMPORT`) into one **unmapped** area per warehouse and product (`floorId: null`, location code `MAIN-UNMAPPED-A10`), so they count in the inventory right away. Placing one on the map is a `PATCH /placements/:id` with `floorId`, `x`, `y`.
- `GET /import/stock/template` → a CSV template.
- `GET /unmapped` → per warehouse, the boxes still waiting to be placed on the map.
- Floors may have their own size: `width` and `length` on a floor (in `POST /warehouses`, `PATCH /warehouses/:id` floors[] or `POST /warehouses/:id/floors`); `null` means the floor uses the warehouse size.
- Doors (marked areas on a floor, not stock): `GET /doors?warehouse=MAIN`, `POST /doors` `{ warehouseId, floorId, x, y, width, depth, height?, label? }`, `PUT /doors/:id`, `DELETE /doors/:id`. Snapshots carry `doors` and `settings.doorColor`.
- `PUT /settings` `{ "doorColor": "#facc15" }` → the colour every door uses. No product may use it (400 `reserved_color`), and it can't be set to a colour a product already uses (409).
- `GET /health` → `{ ok, schemaVersion, revision, demo }`, or `503 database_unavailable` if the database can't be reached.
