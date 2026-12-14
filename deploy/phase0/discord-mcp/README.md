# discord-mcp

Read-only MCP server (streamable HTTP, stateless JSON responses) that lets a
claude.ai custom connector read captured Discord messages from
`ragbot.public.rag_discord_messages`. Coverage starts 2026-07-26 (live capture);
older history lives only in Qdrant chunks and is intentionally not exposed.

Plain Node with one dependency (`pg`). Railway service `discord-mcp`, serverless
(sleeps after ~5 min without outbound traffic), capped at 0.25 vCPU / 256 MB.

## Tools

| Tool | Purpose |
|---|---|
| `list_channels` | Channels with message/thread/author counts and last activity |
| `get_recent_messages(channel?, since_hours, limit, cursor?)` | Window of messages, keyset-paginated (older pages via `next_cursor`) |
| `search_messages(query, channel?, author?, since?, limit, cursor?)` | Postgres full-text search (`websearch_to_tsquery`) plus substring match |
| `get_activity_stats(since_hours, top_members)` | Totals, per-channel counts, top members, messages per day |
| `get_thread(message_id)` | Whole Discord thread, or the full reply chain for channel messages |

Results are capped (200 messages per page, 2,000 chars per message, ~120 KB per
response) and include author display name, channel, thread, timestamp and a
`discord.com/channels/...` link.

## Auth

Built-in OAuth 2.1 authorization server: discovery metadata, dynamic client
registration (redirect URIs limited to `ALLOWED_REDIRECT_HOSTS`, default
claude.ai/claude.com/localhost), PKCE S256, and a consent page gated by
`OWNER_PASSPHRASE` (5 failures per 15 minutes locks it). Clients, codes and
tokens are HMAC-signed with `OAUTH_SIGNING_SECRET`, so restarts and sleep don't
break connections. Access tokens last 1 hour, refresh tokens 30 days.

Revoke all access: change `OAUTH_SIGNING_SECRET` (forces re-auth). Change who can
approve: change `OWNER_PASSPHRASE`.

## Database access

Connects over the private network as `discord_mcp_ro`: SELECT on
`rag_discord_messages` only, `default_transaction_read_only = on`,
`statement_timeout = 10s`, connection limit 5. The pool drops idle connections
after 5 seconds so the service can sleep.

## Variables

`DATABASE_URL`, `PUBLIC_URL`, `OWNER_PASSPHRASE`, `OAUTH_SIGNING_SECRET`, `PORT=8080`,
optional `ALLOWED_REDIRECT_HOSTS`.

## Deploy and test

```bash
cd deploy/phase0/discord-mcp
railway up . --path-as-root --service discord-mcp --detach
node test_e2e.mjs https://discord-mcp-production-61a3.up.railway.app /path/to/passphrase.txt
```

Connector URL: `https://discord-mcp-production-61a3.up.railway.app/mcp`
