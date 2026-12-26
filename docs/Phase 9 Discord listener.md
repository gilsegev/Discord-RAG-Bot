# Phase 9 Discord Gateway Listener

## Purpose

`ragbot-discord-listener` is the dedicated Discord ingress service for Phase 9
messages and Phase 10 reaction feedback.
It maintains a Discord Gateway connection, receives `MESSAGE_CREATE` events from
one explicitly configured server, excludes configured channels, and forwards
normalized events to the Phase 9 n8n intake workflow.

It is separate from the existing `discord_notifier` container and uses its own
Discord application, bot token, Docker container, and runtime configuration.

```text
Discord Gateway
-> ragbot-discord-listener
-> http://n8n:5678/webhook/rag-intake-phase-9
-> active / passive / ignored routing
-> shared RAG core when eligible
```

The listener does not expose a public port.

## Phase 9C.1 Continuous Capture

The listener marks each accepted `MESSAGE_CREATE` envelope as a capture
candidate and includes the metadata needed to reproduce the historical
chunker's message record:

- Discord creation timestamp
- parent channel and thread IDs/names
- direct reply-parent message ID
- author hash and Discord username
- message type and attachment presence

The Phase 9 intake workflow normalizes and validates this envelope, then writes
eligible human messages to `rag_discord_messages` as its first durable action.
The same transaction adds one `rag_pending_chunk_work` row. Both inserts are
idempotent by Discord message ID. Manual, regression, evaluator, bot, webhook,
system, excluded-channel, and corpus-ineligible events are not captured.

Capture precedes active/passive routing, but the accepted MVP delivery limitation
remains: a queue overflow or failure to reach n8n is logged and the message is
not retried.

Before pushing the Phase 9C.1 workflow to an existing deployment, apply:

```bash
cd ~/Discord-RAG-Bot/deploy/phase0
docker compose exec -T postgres \
  psql -U ragbot_admin -d ragbot \
  < sql/07-phase9c1-incremental-capture-migration.sql
```

Docker initialization scripts do not rerun against an existing Postgres volume,
so deploying the workflow before this migration would make intake fail at its
first database action.

## Repeated Questions And Typing Indicator

When a member tags the bot, the listener shows the typing indicator in that
channel until every open question there is finished.

If the same member asks the same question again in the same channel, the repeat
is not answered while the first is in progress or within 60 seconds of it. It is
sent to intake with `is_duplicate = true`, so it is still captured. After a
failure or a refusal, asking again works immediately. Questions are still
answered one at a time.

## Discord Application Configuration

Create a dedicated Discord application and bot in the Discord Developer Portal.

Enable:

- `Message Content Intent` on the application's **Bot** page

Grant only:

- `View Channels`
- `Read Message History`
- `Send Messages` in channels where active-call responses are enabled

Active-call responses are posted by n8n through Discord's authenticated Bot API
using the originating channel ID. Phase 9 passive shadow-mode events continue to
set `allow_discord_post = false`, so granting the permission does not enable
passive posting by itself.

Discord channel permissions remain the primary visibility boundary. The
server-side exclusion list provides an additional denylist for channels the bot
can view but the RAG pipeline must not process.

## Server Configuration

On Oracle:

```bash
cd ~/Discord-RAG-Bot/deploy/phase0
```

Add these values to the existing uncommitted `.env` file:

```env
DISCORD_BOT_TOKEN=replace_with_the_dedicated_bot_token
DISCORD_AUTHOR_HASH_SALT=replace_with_a_long_random_secret
DISCORD_ALLOWED_GUILD_ID=replace_with_the_discord_server_id
DISCORD_EXCLUDED_CHANNEL_IDS=111111111111111111,222222222222222222
```

Generate the author-hash salt on the server:

```bash
openssl rand -hex 32
```

Do not commit or print the completed `.env` file.

Discord IDs can be copied after enabling **Developer Mode** under Discord's
Advanced settings, then using **Copy Server ID** or **Copy Channel ID**.

The listener fails closed when its token, salt, or guild ID is missing. An empty
`DISCORD_EXCLUDED_CHANNEL_IDS` value means that it monitors every text channel
the bot can view in the configured guild. Excluding a parent channel also
excludes all threads under that channel.

## Build And Start

The listener uses a Compose profile so it is not started before secrets and
channel scope are configured.

```bash
cd ~/Discord-RAG-Bot/deploy/phase0
docker compose --profile discord-listener build discord-listener
docker compose --profile discord-listener up -d discord-listener
```

Check it:

```bash
docker compose --profile discord-listener ps discord-listener
docker compose --profile discord-listener logs --tail 100 discord-listener
```

A healthy startup logs `Discord Gateway ready` without logging message content or
the bot token.

## Always-On Behavior

The service has:

```yaml
restart: unless-stopped
```

After the first successful `up -d`, Docker restarts it after process failure,
Docker daemon restart, or server reboot. No cron job or systemd unit is needed
beyond the existing Docker service.

If an operator explicitly runs `docker stop ragbot-discord-listener`, it remains
stopped until started again:

```bash
docker compose --profile discord-listener up -d discord-listener
```

## Update And Restart

After pulling listener code changes:

```bash
cd ~/Discord-RAG-Bot/deploy/phase0
docker compose --profile discord-listener up -d --build discord-listener
```

To change guild/channel configuration, edit `.env`, then recreate the service:

```bash
docker compose --profile discord-listener up -d --force-recreate discord-listener
```

## Stop Or Disable

Emergency stop:

```bash
docker compose --profile discord-listener stop discord-listener
```

Remove the listener container without affecting the rest of the RAG stack:

```bash
docker compose --profile discord-listener rm -f discord-listener
```

Revoking or resetting the dedicated bot token in Discord is the external kill
switch.

## Validation

Send test messages in one included channel and inspect:

```bash
docker compose --profile discord-listener logs -f discord-listener
docker compose logs -f n8n
```

Expected routing:

| Message | Phase 9 route |
|---|---|
| Direct bot mention | `active_call` |
| Relevant ordinary question | `passive_candidate` |
| Acknowledgement such as `thanks` | `ignored` |
| Bot, webhook, or system message | `ignored` |

For passive candidates, verify `response_status = not_posted` and
`discord_response_message_id IS NULL` in Postgres.

## Operational Notes

- The listener processes one n8n delivery at a time through a bounded in-memory
  queue. This avoids a burst of Discord traffic creating uncontrolled concurrent
  RAG runs.
- The listener caches recently seen message IDs and marks repeat Gateway delivery
  as duplicate. The Phase 9 intake records it as ignored.
- `DISCORD_EXCLUDED_CHANNEL_IDS` is a denylist. The listener drops those channels
  before sending anything to n8n, and it does not create ignored transactions for
  excluded-channel traffic.
- Delivery is intentionally not retried after an ambiguous timeout because the
  current intake does not yet enforce durable idempotency by Discord message ID.
- Message content is not written to listener logs.
- A thread is excluded when either its own ID or its parent channel ID is in the
  exclusion list.
