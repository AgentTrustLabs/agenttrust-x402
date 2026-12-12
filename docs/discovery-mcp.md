# Discovery MCP tools

The MCP server exposes two read-only discovery tools,
`discover_services` and `get_service_details`, alongside the other six
tools in `src/mcp/tools.ts` (eight tools in total). Each is a thin,
strictly-validated adapter over the service registry — no business logic
in the tool, bounded inputs, bounded errors.

The tools read the same persistent SQLite registry the operator CLI
writes and the Discovery API serves. The MCP server opens it from
`$AGENTTRUST_DISCOVERY_DB`, or from the default database path when its
directory exists (`src/mcp/server.ts`). When no registry is configured
or it cannot be opened, both tools fail closed with
`STORE_UNAVAILABLE` — they never serve an empty or fabricated registry.

Discovery is Concordium Testnet only. A service is discoverable
(`status: "active"`, `available: true`, with `paymentRequirements`)
only while its provider verification is TRUSTED
(`providerVerification.status: "verified"`); registration alone never
makes a service active. See the activation policy in
[discovery.md](discovery.md#activation-policy).

## Tools

### `discover_services`

Find API services an agent can use. Read-only.

**Input schema:**

```json
{
  "type": "object",
  "properties": {
    "query": { "type": "string", "minLength": 1, "maxLength": 512 },
    "category": { "type": "string", "enum": ["data", "compute", "content", "communication", "utility", "other"] },
    "network": { "type": "string", "enum": ["testnet"] },
    "status": { "type": "string", "enum": ["active", "inactive", "all"] },
    "limit": { "type": "integer", "minimum": 1, "maximum": 25 }
  },
  "required": [],
  "additionalProperties": false
}
```

**Behaviour:** a thin adapter over `registry.list()` + `toServiceView()` with the same
filters as `GET /api/services` (`q` ← `query`, `category`, `network`,
`status`, `limit`). Default `status` is `active`, default `limit` is 10
(the MCP search limit in `src/mcp/tools.ts`).

**Output:** the same service-view shape as the HTTP list response, plus
the applied `filters`. Illustrative example — an active service is
necessarily a verified one:

```json
{
  "services": [ { "id": "...", "name": "...", "category": "...", "endpoint": "...", "provider": { "tokenId": 1004, "ownerAccount": "...", "agentUri": "..." }, "network": "ccd:4221332d34e1694168c2a0c0b3fd0f27", "pricing": { "amountMicroCcd": "10", "asset": "CCD", "payTo": "...", "maxTimeoutSeconds": 300 }, "status": "active", "available": true, "providerVerification": { "status": "verified", "decision": "TRUSTED" }, "paymentRequirements": { "scheme": "exact", "network": "ccd:4221332d34e1694168c2a0c0b3fd0f27", "asset": "CCD", "amount": "10", "payTo": "...", "maxTimeoutSeconds": 300, "extra": {} } } ],
  "total": 1,
  "filters": { "status": "active", "limit": 10 }
}
```

### `get_service_details`

Fetch one service by id. Read-only.

**Input schema:**

```json
{
  "type": "object",
  "properties": {
    "service_id": { "type": "string", "minLength": 1, "maxLength": 64 }
  },
  "required": ["service_id"],
  "additionalProperties": false
}
```

**Behaviour:** a thin adapter over `registry.get(id)` + `toServiceView()`.
The id must match the `svc_<slug>` pattern. An unknown id returns a
bounded `INVALID_INPUT` error (`service not found`), not an empty result.

**Output:** the same shape as `GET /api/services/:id` — one service view,
including `pricing` and `providerVerification`, and
`paymentRequirements` only when the service is discoverable (stored
active **and** verified TRUSTED). An inactive or unverified service is
returned with `available: false` and no `paymentRequirements`, so an
agent can see why it is not usable.

## Security posture (same as the existing MCP tools)

- **No business logic in the tool.** The tool validates inputs and calls
  the registry; the registry owns validation, filtering, and the
  verification-status model.
- **Bounded inputs.** `maxStringLength` 512, `maxSearchLimit` 25,
  `maxInputBytes` 8 KiB — the same `LIMITS` as `src/mcp/tools.ts`.
- **Closed enums.** `network` is `testnet` only; `category` and `status`
  are enumerated. Anything else is `UNSUPPORTED_NETWORK` /
  `INVALID_INPUT`, never a silent default.
- **No forbidden fields.** The shared `assertNoForbiddenFields` rejects
  operator-only fields (`authorization`, `private_key`, `seed`, `url`,
  `endpoint`, `settle`, …). A client cannot supply an endpoint, a
  registry URL, or a settlement switch through these tools.
- **No settlement.** Neither tool can pay, settle, or construct a
  transaction. `discover_services` and `get_service_details` only *read*
  prices and requirements. Payment still goes through the normal x402
  flow (402 → `X-PAYMENT` → 200) outside MCP.
- **No trust fabrication.** The tools surface `providerVerification`
  exactly as stored (`registered` / `verified` / `rejected` /
  `unverified`). They never compute a reputation or a trust score, and
  they never upgrade `registered` to `verified`.

## What is deliberately not provided

- **No registration tool.** Writing to the registry is an operator action.
  A `register_service` tool would need operator authorization, which MCP
  deliberately cannot accept (`AUTHORIZATION_NOT_ACCEPTED`). Registration
  stays operator-side until that authorization model is designed.
- **No verification write.** Running `verifyAgent` to update a stored
  verification status over MCP would let a client choose the registry
  payload and the fetch target. Updating stored verification stays
  operator-side; `trust.verify` derives a fresh verdict independently
  and writes nothing to the registry.
- **No `trust.verify` replacement.** Provider trust is already covered by
  the existing `trust.verify` tool (token id → TRUSTED / REJECTED /
  INCONCLUSIVE). The discovery tools surface the *stored* verification
  status; they do not re-derive it. An agent that needs a fresh verdict
  calls `trust.verify` with the provider's `tokenId`.
- **No marketplace.** No listings, no reviews, no escrow, no tokenomics.
  Discovery is a directory, not a market.

## Tests

`test/mcp-discovery.test.mts` covers both tools against synthetic
fixtures: filtering, the activation-policy projection (an unverified
service is never returned as active or payable), bounded errors, and
the unconfigured-store failure.
