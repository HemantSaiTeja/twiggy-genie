# Architecture

## Diagram

```mermaid
flowchart LR
  subgraph Clients
    CD[Claude Desktop / Cursor / MCP Inspector]
    UI[Genie web UI<br/>public/]
  end
  subgraph "Twiggy service (one Node process)"
    CHAT["/api/chat (SSE)"]
    GEN["Genie agent<br/>src/agent/genie.js<br/>code gates"]
    LLM["LLM driver<br/>src/agent/llm.js"]
    RUL["Rules planner<br/>src/agent/rules.js"]
    MCP["/mcp  MCP server<br/>src/mcp.js<br/>Streamable HTTP + Bearer"]
    REST["/api/*  REST<br/>src/server.js"]
    COM["Commerce core<br/>src/commerce.js<br/>+ guardrails.js"]
    SIM["Order simulator<br/>(1 s tick)"]
    SSE["/api/orders-stream (SSE)"]
    DB[(SQLite<br/>node:sqlite)]
  end
  EXT[(OpenAI-compatible LLM<br/>Groq / Gemini / OpenRouter)]

  CD -- "tools/call + Bearer token" --> MCP
  UI -- "chat message" --> CHAT --> GEN
  GEN -- "LLM mode" --> LLM -- "chat completions (stream)" --> EXT
  GEN -- "offline mode" --> RUL
  LLM & RUL -- "callTool via gate" --> GEN
  GEN -- "MCP client, user's token" --> MCP
  UI -- "auth, profile, cart" --> REST
  MCP --> COM
  REST --> COM
  COM <--> DB
  SIM --> DB
  SIM -- "status events" --> SSE --> UI
```

Genie does not call the commerce code directly. It is an MCP client of `/mcp`, so it goes through exactly the same tools, schemas and guardrails as an outside assistant. Genie's own gates sit *on top* of the server's, never instead of them.

### Request path of an order

```
user: "spicy veg under 300 in 30 min"
 └─ Genie → search_restaurants{min_spice:4,max_price:300,max_eta_minutes:30}   (server filters by profile diet + allergens)
 └─ Genie → add_to_cart{dish_id}                                               (server re-checks diet/allergen/open/deliverable)
 └─ Genie → preview_order → confirmation_id cf_… (5 min, bound to cart hash)    → shown to user, turn ends
user: "yes"
 └─ Genie gate: preview from an earlier turn? latest message affirmative? same id? total ≤ ₹2,000 or second yes?
 └─ Genie → place_order{confirmation_id, high_value_ack}                        (server re-checks id, expiry, cart hash, ack)
 └─ simulator: PLACED → ACCEPTED → PREPARING → OUT_FOR_DELIVERY → DELIVERED   → pushed to chat over SSE
```

## Data model (SQLite)

```mermaid
erDiagram
  restaurants ||--o{ dishes : has
  users ||--o{ tokens : "authenticates with"
  users ||--o{ cart_items : owns
  dishes ||--o{ cart_items : "is in"
  users ||--o{ confirmations : "previews"
  users ||--o{ orders : places
  restaurants ||--o{ orders : fulfils

  restaurants {
    text id PK "R001..R120"
    text name
    text city
    text cuisine
    text description "untrusted"
    real lat
    real lng
    real rating
    text open_hours
    int is_open
    int price_band
  }
  dishes {
    text id PK "D0001..D3000"
    text restaurant_id FK
    text name
    text veg_type "veg|egg|nonveg"
    int jain_friendly
    int spice_level
    text allergens "JSON array"
    int price
    int prep_minutes
    real rating
  }
  users {
    text id PK
    text email UK
    text password_hash "scrypt"
    text name
    text diet "veg|jain|eggetarian|nonveg"
    text allergens "JSON array"
    int budget
    text city
    text address
    real lat
    real lng
    int is_eval
  }
  tokens {
    text token PK "tw_..."
    text user_id FK
    text created_at
  }
  cart_items {
    text user_id PK
    text dish_id PK
    int quantity
    text added_at
  }
  confirmations {
    text id PK "cf_..."
    text user_id
    text cart_hash "sha256 of items+qty"
    int total
    int expires_at
    int used
  }
  orders {
    text id PK "ORD-..."
    text user_id FK
    text restaurant_id
    text items "JSON snapshot"
    int total
    text status
    text address
    int eta_minutes
    text timeline "JSON"
    text created_at
    int updated_at
  }
```

* The catalogue (restaurants, dishes) is read-only and also held in memory for fast filtering (3,000 rows).
* A cart holds dishes from one restaurant only (`DIFFERENT_RESTAURANT` otherwise).
* Orders store a snapshot of items and prices, so later menu changes don't rewrite history.
* Genie's conversation state (message history, last preview, second-confirmation flag, constraints stated in chat) lives in memory, keyed by user and conversation id.

## Trade-offs

| Decision | Why | Cost |
|---|---|---|
| One Node process for API + MCP + agent + UI | Simplest to run, test and deploy; one `npm start` | Doesn't scale parts independently |
| SQLite via built-in `node:sqlite` | Zero setup, real SQL and transactions, seeds itself | Single writer; ephemeral on free hosts (re-seeds on restart). Postgres is the production path |
| Stateless MCP (fresh server per request, `enableJsonResponse`) | No session state to leak between users; works behind any load balancer | No server-initiated MCP notifications; live tracking uses a separate SSE endpoint instead |
| Static opaque bearer tokens | Matches the eval contract (`/api/eval/token`) and works in every MCP client | No expiry or scopes; production should use MCP OAuth |
| Guardrails in the commerce layer, not only in prompts | They hold for *any* client (Claude, Cursor, a buggy agent) | Duplicated, stricter checks in Genie's gate (deliberate defence in depth) |
| Search returns only dishes that are safe for the profile | The model never even sees an unsafe option to pick | `get_menu` still shows everything with `safe_for_you`, so the agent can explain refusals |
| Strip injected sentences from descriptions (not just warn) | A model can't follow text it never receives | Regex heuristics can miss novel phrasings; the "untrusted data" label and the server-side rules (no address tool, confirmation ids) are the backstop |
| Confirmation id bound to a cart hash, 5 min TTL, single use | Stops "preview one thing, order another" and replayed approvals | The user must re-confirm after any cart change |
| Genie's `place_order` gate needs the yes in a *later* turn | The model can't approve its own preview in one turn | One more round trip for the user, by design |
| OpenAI-compatible LLM driver, no SDK | Works with Groq, Gemini, OpenRouter, OpenAI by env var | Each provider's quirks (usage reporting, schema support) handled by hand |
| Offline rules planner alongside the LLM | App and evals run with no key; reproducible baseline | Tuned on the sample intents; won't generalise like an LLM |
| ETA = prep + haversine × 1.3 at 24 km/h + 5 min | Deterministic, explainable, matches the brief | Ignores traffic and rider availability |
| `is_open` from the dataset is the source of truth | Evals don't depend on the time of day | `ENFORCE_OPEN_HOURS=1` adds real IST hours when wanted |
