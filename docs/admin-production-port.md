# Production administrative authorization port

Based on `0b144e0d71bfebbb90329079034d16de816370d3`. A clean local build reproduced the live hashes for main.js, is-authenticated.middleware.js and services/instances.service.js. This proves the replacement boundary, not the full runtime provenance.

The change adds only GET /api/admin/authorization, the signed administrative router, a bounded JSON parser and its safe parser error handler. Existing authentication, user APIs and WebRTC controllers are unchanged. ADMIN is revalidated against the current active Infotec operator; the selected tenant never substitutes the actor session. The delegated CRM command preserves the exact signed body/context and is revalidated by instances.

The gateway helper contains only existing readiness/address/network validation semantics. It retains no keys, signs no token and installs no gateway/public telephony feature. If gateway settings are absent, gateway writes remain rejected. No package, lockfile or ordinary middleware/helper changed.

Signed delegation uses only ADMIN_INSTANCES_API_URL, validated as a loopback HTTP origin without userinfo/path/query/hash, with environment-specific defaults8000/7100. The normal SDK INSTANCES_API_URL is unchanged and is never used for signed administration. Redirects are disabled.

Validation uses a mocked CRM, mocked HTTP delegation, local synthetic signing keys and an isolated Express listener. It covers missing Bearer, stale/foreign/deleted actors, signed production/homolog separation, unchanged delegated context and validation-only gateway behavior. No real credentials or SQL write were used. Deployment still requires protected production control public keys, an environment-specific revision key, the reviewed instances port and public-proxy rejection of internal routes. Nothing here deploys, configures or restarts a live service.
