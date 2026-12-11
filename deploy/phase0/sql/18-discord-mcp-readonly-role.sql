-- Read-only Postgres role for the discord-mcp service (deploy/phase0/discord-mcp).
--
-- Reconstructed from the service README: the role was created by hand in
-- Railway Postgres and the original statements were never saved. Compare with
-- the live role (\du discord_mcp_ro, \dp rag_discord_messages) before relying on it.
--
-- Run against the ragbot database as the owner/admin role, with psql:
--   psql "$ADMIN_DATABASE_URL" -v discord_mcp_ro_password='...' \
--        -f deploy/phase0/sql/18-discord-mcp-readonly-role.sql
-- Never commit the real password; it lives only in the discord-mcp
-- DATABASE_URL variable on Railway.

SELECT format('CREATE ROLE discord_mcp_ro LOGIN PASSWORD %L', :'discord_mcp_ro_password')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'discord_mcp_ro')
\gexec

ALTER ROLE discord_mcp_ro
    NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT
    CONNECTION LIMIT 5;
ALTER ROLE discord_mcp_ro SET default_transaction_read_only = on;
ALTER ROLE discord_mcp_ro SET statement_timeout = '10s';

-- SELECT on rag_discord_messages only.
GRANT CONNECT ON DATABASE ragbot TO discord_mcp_ro;
GRANT USAGE ON SCHEMA public TO discord_mcp_ro;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM discord_mcp_ro;
GRANT SELECT ON TABLE public.rag_discord_messages TO discord_mcp_ro;
