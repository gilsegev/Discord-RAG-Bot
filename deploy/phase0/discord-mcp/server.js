// Read-only MCP server over rag_discord_messages, for claude.ai custom connectors.
// Stateless by design: OAuth clients, codes and tokens are HMAC-signed blobs, so
// restarts and Railway sleep never invalidate a connection. Only dependency: pg.
import http from "node:http";
import crypto from "node:crypto";
import pg from "pg";

const PORT = Number(process.env.PORT || 8080);
const PUBLIC_URL = required("PUBLIC_URL").replace(/\/$/, "");
const OWNER_PASSPHRASE = required("OWNER_PASSPHRASE");
const SIGNING_SECRET = required("OAUTH_SIGNING_SECRET");
const ALLOWED_REDIRECT_HOSTS = (process.env.ALLOWED_REDIRECT_HOSTS
  || "claude.ai,claude.com,localhost,127.0.0.1").split(",").map((h) => h.trim()).filter(Boolean);
const ACCESS_TTL = 3600;
const REFRESH_TTL = 30 * 86400;
const MAX_BODY = 64 * 1024;
const MAX_RESPONSE_CHARS = 120_000;
const MAX_CONTENT_CHARS = 2000;
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"];
const MCP_URL = `${PUBLIC_URL}/mcp`;
const RESOURCE_METADATA_URL = `${PUBLIC_URL}/.well-known/oauth-protected-resource/mcp`;

// Small pool that drops idle connections quickly so Railway serverless can sleep.
const pool = new pg.Pool({
  connectionString: required("DATABASE_URL"),
  max: 2,
  idleTimeoutMillis: 5000,
  connectionTimeoutMillis: 10000,
  application_name: "discord-mcp",
});
pool.on("error", (err) => console.error("pg pool error", err.message));

function required(name) {
  const value = (process.env[name] || "").trim();
  if (!value) throw new Error(`${name} must be set`);
  return value;
}

// ---------- signing ----------

const b64u = (buf) => Buffer.from(buf).toString("base64url");
const hmac = (data) => crypto.createHmac("sha256", SIGNING_SECRET).update(data).digest();

function sign(typ, payload) {
  const body = b64u(JSON.stringify({ ...payload, typ }));
  return `${body}.${b64u(hmac(`${typ}.${body}`))}`;
}

function verify(typ, token) {
  if (typeof token !== "string" || token.length > 8192) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = hmac(`${typ}.${body}`);
  const given = Buffer.from(sig, "base64url");
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (payload.typ !== typ) return null;
    if (payload.exp && payload.exp < now()) return null;
    return payload;
  } catch {
    return null;
  }
}

const now = () => Math.floor(Date.now() / 1000);
const clientSecretFor = (clientId) => hmac(`client_secret.${clientId}`).toString("hex");

function safeEqual(a, b) {
  const ha = hmac(`cmp.${a}`);
  const hb = hmac(`cmp.${b}`);
  return crypto.timingSafeEqual(ha, hb);
}

// Single-use enforcement for auth codes; bounded and in-memory (codes live 5 minutes).
const usedCodes = new Map();
function markCodeUsed(jti, exp) {
  for (const [key, expiry] of usedCodes) if (expiry < now()) usedCodes.delete(key);
  if (usedCodes.has(jti)) return false;
  if (usedCodes.size > 1000) usedCodes.delete(usedCodes.keys().next().value);
  usedCodes.set(jti, exp);
  return true;
}

// Passphrase brute-force guard: 5 failures per 15 minutes locks approvals.
const failures = [];
function passphraseLocked() {
  const cutoff = Date.now() - 15 * 60 * 1000;
  while (failures.length && failures[0] < cutoff) failures.shift();
  return failures.length >= 5;
}

// ---------- http helpers ----------

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== "string";
  res.writeHead(status, {
    "Content-Type": isJson ? "application/json" : "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "WWW-Authenticate, Mcp-Session-Id",
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new Error("body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function readForm(req) {
  const raw = await readBody(req);
  const type = req.headers["content-type"] || "";
  if (type.includes("application/json")) return raw ? JSON.parse(raw) : {};
  return Object.fromEntries(new URLSearchParams(raw));
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function oauthError(res, status, error, description) {
  send(res, status, { error, error_description: description });
}

// ---------- OAuth ----------

const authServerMetadata = () => ({
  issuer: PUBLIC_URL,
  authorization_endpoint: `${PUBLIC_URL}/authorize`,
  token_endpoint: `${PUBLIC_URL}/token`,
  registration_endpoint: `${PUBLIC_URL}/register`,
  response_types_supported: ["code"],
  grant_types_supported: ["authorization_code", "refresh_token"],
  code_challenge_methods_supported: ["S256"],
  token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
  scopes_supported: ["read"],
});

const protectedResourceMetadata = () => ({
  resource: MCP_URL,
  authorization_servers: [PUBLIC_URL],
  scopes_supported: ["read"],
  bearer_methods_supported: ["header"],
  resource_name: "Discord Insights (read-only)",
});

function redirectAllowed(uri) {
  try {
    const url = new URL(uri);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return false;
    return ALLOWED_REDIRECT_HOSTS.some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`));
  } catch {
    return false;
  }
}

async function handleRegister(req, res) {
  let meta;
  try {
    meta = JSON.parse(await readBody(req));
  } catch {
    return oauthError(res, 400, "invalid_client_metadata", "Body must be JSON");
  }
  const redirectUris = meta.redirect_uris;
  if (!Array.isArray(redirectUris) || !redirectUris.length || redirectUris.length > 10
      || !redirectUris.every((u) => typeof u === "string" && redirectAllowed(u))) {
    return oauthError(res, 400, "invalid_redirect_uri", "redirect_uris not allowed");
  }
  const authMethod = meta.token_endpoint_auth_method || "client_secret_post";
  if (!authServerMetadata().token_endpoint_auth_methods_supported.includes(authMethod)) {
    return oauthError(res, 400, "invalid_client_metadata", "Unsupported token_endpoint_auth_method");
  }
  const clientName = typeof meta.client_name === "string" ? meta.client_name.slice(0, 100) : "MCP client";
  const issuedAt = now();
  const clientId = sign("client", { r: redirectUris, m: authMethod, n: clientName, iat: issuedAt });
  const response = {
    client_id: clientId,
    client_id_issued_at: issuedAt,
    client_name: clientName,
    redirect_uris: redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: authMethod,
    scope: "read",
  };
  if (authMethod !== "none") {
    response.client_secret = clientSecretFor(clientId);
    response.client_secret_expires_at = 0;
  }
  send(res, 201, response);
}

function authorizePage({ clientName, request, error }) {
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Authorize Discord Insights</title>
<style>body{font-family:system-ui,sans-serif;max-width:420px;margin:12vh auto;padding:0 16px;color:#222}
input,button{font:inherit;padding:8px 12px;margin:6px 0;width:100%;box-sizing:border-box}
button{cursor:pointer}.err{color:#b00020}.muted{color:#666;font-size:.9em}</style></head><body>
<h2>Discord Insights</h2>
<p><b>${escapeHtml(clientName)}</b> is requesting <b>read-only</b> access to captured Discord messages.</p>
${error ? `<p class="err">${escapeHtml(error)}</p>` : ""}
<form method="post" action="/authorize">
<input type="hidden" name="request" value="${escapeHtml(request)}">
<label>Owner passphrase<input type="password" name="passphrase" autocomplete="current-password" autofocus></label>
<button name="action" value="approve" type="submit">Approve</button>
<button name="action" value="deny" type="submit">Deny</button>
</form><p class="muted">Access tokens last 1 hour and refresh for up to 30 days.</p></body></html>`;
}

const pageHeaders = {
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https:; frame-ancestors 'none'",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

function redirectWith(res, redirectUri, params) {
  const url = new URL(redirectUri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null) url.searchParams.set(k, v);
  res.writeHead(302, { Location: url.toString(), "Cache-Control": "no-store" });
  res.end();
}

function handleAuthorizeGet(url, res) {
  const p = Object.fromEntries(url.searchParams);
  const client = verify("client", p.client_id);
  if (!client) return send(res, 400, "<p>Unknown client_id.</p>", pageHeaders);
  if (!p.redirect_uri || !client.r.includes(p.redirect_uri)) {
    return send(res, 400, "<p>redirect_uri does not match the registered client.</p>", pageHeaders);
  }
  if (p.response_type !== "code") {
    return redirectWith(res, p.redirect_uri, { error: "unsupported_response_type", state: p.state });
  }
  if (!p.code_challenge || p.code_challenge_method !== "S256") {
    return redirectWith(res, p.redirect_uri, {
      error: "invalid_request", error_description: "PKCE S256 required", state: p.state,
    });
  }
  const request = sign("authreq", {
    c: p.client_id, r: p.redirect_uri, ch: p.code_challenge, s: p.state ?? null, exp: now() + 600,
  });
  send(res, 200, authorizePage({ clientName: client.n, request }), pageHeaders);
}

async function handleAuthorizePost(req, res) {
  const form = await readForm(req);
  const authReq = verify("authreq", form.request);
  if (!authReq) return send(res, 400, "<p>Authorization request expired. Start again from Claude.</p>", pageHeaders);
  const client = verify("client", authReq.c);
  if (!client) return send(res, 400, "<p>Unknown client.</p>", pageHeaders);
  const state = authReq.s ?? undefined;
  if (form.action === "deny") return redirectWith(res, authReq.r, { error: "access_denied", state });
  if (passphraseLocked()) {
    return send(res, 429, authorizePage({
      clientName: client.n, request: form.request, error: "Too many failed attempts. Try again in 15 minutes.",
    }), pageHeaders);
  }
  if (!safeEqual(String(form.passphrase || ""), OWNER_PASSPHRASE)) {
    failures.push(Date.now());
    console.warn("authorize: wrong passphrase");
    return send(res, 401, authorizePage({
      clientName: client.n, request: form.request, error: "Wrong passphrase.",
    }), pageHeaders);
  }
  const code = sign("code", {
    c: authReq.c, r: authReq.r, ch: authReq.ch, j: crypto.randomUUID(), exp: now() + 300,
  });
  console.log("authorize: approved client", client.n);
  redirectWith(res, authReq.r, { code, state });
}

function issueTokens(clientId) {
  return {
    access_token: sign("access", { c: clientId, exp: now() + ACCESS_TTL }),
    token_type: "Bearer",
    expires_in: ACCESS_TTL,
    refresh_token: sign("refresh", { c: clientId, j: crypto.randomUUID(), exp: now() + REFRESH_TTL }),
    scope: "read",
  };
}

async function handleToken(req, res) {
  let form;
  try {
    form = await readForm(req);
  } catch {
    return oauthError(res, 400, "invalid_request", "Unreadable body");
  }
  let clientId = form.client_id;
  let clientSecret = form.client_secret;
  const basic = /^Basic (.+)$/i.exec(req.headers.authorization || "");
  if (basic) {
    const [id, secret] = Buffer.from(basic[1], "base64").toString("utf8").split(":");
    clientId = decodeURIComponent(id || "");
    clientSecret = decodeURIComponent(secret || "");
  }
  const client = verify("client", clientId);
  if (!client) return oauthError(res, 401, "invalid_client", "Unknown client");
  if (client.m !== "none" && !(clientSecret && safeEqual(clientSecret, clientSecretFor(clientId)))) {
    return oauthError(res, 401, "invalid_client", "Invalid client credentials");
  }

  if (form.grant_type === "authorization_code") {
    const code = verify("code", form.code);
    if (!code || code.c !== clientId) return oauthError(res, 400, "invalid_grant", "Invalid or expired code");
    if (form.redirect_uri && form.redirect_uri !== code.r) {
      return oauthError(res, 400, "invalid_grant", "redirect_uri mismatch");
    }
    const challenge = b64u(crypto.createHash("sha256").update(String(form.code_verifier || "")).digest());
    if (!form.code_verifier || challenge !== code.ch) {
      return oauthError(res, 400, "invalid_grant", "PKCE verification failed");
    }
    if (!markCodeUsed(code.j, code.exp)) return oauthError(res, 400, "invalid_grant", "Code already used");
    return send(res, 200, issueTokens(clientId));
  }
  if (form.grant_type === "refresh_token") {
    const refresh = verify("refresh", form.refresh_token);
    if (!refresh || refresh.c !== clientId) return oauthError(res, 400, "invalid_grant", "Invalid refresh token");
    return send(res, 200, issueTokens(clientId));
  }
  oauthError(res, 400, "unsupported_grant_type", "Unsupported grant_type");
}

// ---------- tool helpers ----------

const clamp = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
};

const MESSAGE_COLUMNS = `message_id, guild_id, channel_id, parent_channel_id, parent_channel_name,
  thread_id, thread_name, parent_message_id, author_display_name, content,
  message_created_at, message_type, has_attachments`;

function formatMessage(row) {
  const content = row.content.length > MAX_CONTENT_CHARS
    ? `${row.content.slice(0, MAX_CONTENT_CHARS)}… [truncated]`
    : row.content;
  const out = {
    id: row.message_id,
    channel: `#${row.parent_channel_name}`,
    author: row.author_display_name,
    at: row.message_created_at.toISOString(),
    content,
    link: `https://discord.com/channels/${row.guild_id}/${row.channel_id}/${row.message_id}`,
  };
  if (row.thread_id) out.thread = row.thread_name;
  if (row.parent_message_id) out.reply_to = row.parent_message_id;
  if (row.has_attachments) out.has_attachments = true;
  return out;
}

// Channel filter accepts a parent channel or thread, by name (with or without #) or ID.
function channelFilter(channel, params) {
  if (channel === undefined || channel === null || String(channel).trim() === "") return "";
  const value = String(channel).trim().replace(/^#/, "");
  params.push(value);
  const i = params.length;
  return /^\d+$/.test(value)
    ? ` AND (parent_channel_id = $${i} OR channel_id = $${i})`
    : ` AND (lower(parent_channel_name) = lower($${i}) OR lower(thread_name) = lower($${i}))`;
}

function encodeCursor(obj) {
  return b64u(JSON.stringify(obj));
}

function decodeCursor(cursor) {
  if (!cursor) return null;
  try {
    return JSON.parse(Buffer.from(String(cursor), "base64url").toString("utf8"));
  } catch {
    throw new ToolError("Invalid cursor");
  }
}

function parseSince(since) {
  if (since === undefined || since === null || since === "") return null;
  const date = new Date(String(since));
  if (Number.isNaN(date.getTime())) throw new ToolError("since must be an ISO 8601 date or datetime");
  return date;
}

class ToolError extends Error {}

// Drop messages from the end of a page until the serialized result fits.
function fitResult(result, key) {
  let text = JSON.stringify(result);
  while (text.length > MAX_RESPONSE_CHARS && result[key].length > 1) {
    result[key] = result[key].slice(0, Math.ceil(result[key].length * 0.75));
    result.truncated = "Result was shortened to fit the size cap; use a smaller limit or the cursor.";
    text = JSON.stringify(result);
  }
  return text;
}

// ---------- tools ----------

const tools = [
  {
    name: "list_channels",
    description: "List Discord channels that have captured messages, with message counts, thread counts and last activity. Coverage starts 2026-07-26 (live capture); older history is not included.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run() {
      const { rows } = await pool.query(`
        SELECT parent_channel_id, parent_channel_name, count(*)::int AS messages,
               count(DISTINCT thread_id)::int AS threads,
               count(DISTINCT author_id_hash)::int AS authors,
               min(message_created_at) AS first_message_at, max(message_created_at) AS last_message_at
        FROM rag_discord_messages
        GROUP BY parent_channel_id, parent_channel_name
        ORDER BY last_message_at DESC`);
      return JSON.stringify({
        channels: rows.map((r) => ({
          id: r.parent_channel_id,
          name: `#${r.parent_channel_name}`,
          messages: r.messages,
          threads: r.threads,
          authors: r.authors,
          first_message_at: r.first_message_at.toISOString(),
          last_message_at: r.last_message_at.toISOString(),
        })),
      });
    },
  },
  {
    name: "get_recent_messages",
    description: "Get recent messages, optionally for one channel or thread. Each page is in chronological order; pass next_cursor to fetch the next page of older messages.",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Channel or thread name (e.g. 'general' or '#general') or Discord ID. Omit for all channels." },
        since_hours: { type: "integer", minimum: 1, maximum: 2160, default: 24, description: "Look back this many hours (max 2160 = 90 days)." },
        limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
        cursor: { type: "string", description: "next_cursor from a previous call." },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args) {
      const sinceHours = clamp(args.since_hours, 1, 2160, 24);
      const limit = clamp(args.limit, 1, 200, 50);
      const params = [sinceHours];
      let where = `message_created_at >= now() - make_interval(hours => $1)`;
      where += channelFilter(args.channel, params);
      const cursor = decodeCursor(args.cursor);
      if (cursor) {
        params.push(cursor.t, cursor.id);
        where += ` AND (message_created_at, message_id) < ($${params.length - 1}::timestamptz, $${params.length})`;
      }
      params.push(limit + 1);
      const { rows } = await pool.query(
        `SELECT ${MESSAGE_COLUMNS} FROM rag_discord_messages WHERE ${where}
         ORDER BY message_created_at DESC, message_id DESC LIMIT $${params.length}`, params);
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      const result = {
        since_hours: sinceHours,
        count: page.length,
        messages: page.reverse().map(formatMessage),
        next_cursor: rows.length > limit && last
          ? encodeCursor({ t: last.message_created_at.toISOString(), id: last.message_id })
          : null,
      };
      return fitResult(result, "messages");
    },
  },
  {
    name: "search_messages",
    description: "Full-text search over captured messages (English stemming; supports quoted phrases, OR, and -exclusions). Also matches literal substrings. Results are ranked by relevance, then recency.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, maxLength: 200 },
        channel: { type: "string", description: "Channel or thread name or ID." },
        author: { type: "string", description: "Author display name (exact, case-insensitive)." },
        since: { type: "string", description: "ISO 8601 date or datetime, e.g. 2026-10-01." },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 25 },
        cursor: { type: "string", description: "next_cursor from a previous call." },
      },
      required: ["query"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args) {
      const query = String(args.query || "").trim().slice(0, 200);
      if (!query) throw new ToolError("query is required");
      const limit = clamp(args.limit, 1, 100, 25);
      const offset = clamp(decodeCursor(args.cursor)?.o, 0, 500, 0);
      const params = [query, `%${query.replace(/[\\%_]/g, "\\$&")}%`];
      let where = `(to_tsvector('english', content) @@ websearch_to_tsquery('english', $1) OR content ILIKE $2)`;
      where += channelFilter(args.channel, params);
      if (args.author) {
        params.push(String(args.author).trim());
        where += ` AND lower(author_display_name) = lower($${params.length})`;
      }
      const since = parseSince(args.since);
      if (since) {
        params.push(since.toISOString());
        where += ` AND message_created_at >= $${params.length}::timestamptz`;
      }
      params.push(limit + 1, offset);
      const { rows } = await pool.query(
        `SELECT ${MESSAGE_COLUMNS},
                ts_rank(to_tsvector('english', content), websearch_to_tsquery('english', $1)) AS rank
         FROM rag_discord_messages WHERE ${where}
         ORDER BY rank DESC, message_created_at DESC
         LIMIT $${params.length - 1} OFFSET $${params.length}`, params);
      const page = rows.slice(0, limit);
      const nextOffset = offset + limit;
      const result = {
        query,
        count: page.length,
        messages: page.map(formatMessage),
        next_cursor: rows.length > limit && nextOffset <= 500 ? encodeCursor({ o: nextOffset }) : null,
      };
      return fitResult(result, "messages");
    },
  },
  {
    name: "get_activity_stats",
    description: "Activity summary for a time window: totals, message counts per channel, most active members, and messages per day (UTC).",
    inputSchema: {
      type: "object",
      properties: {
        since_hours: { type: "integer", minimum: 1, maximum: 2160, default: 168, description: "Look back this many hours (default 168 = 7 days, max 90 days)." },
        top_members: { type: "integer", minimum: 1, maximum: 50, default: 15 },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args) {
      const sinceHours = clamp(args.since_hours, 1, 2160, 168);
      const topMembers = clamp(args.top_members, 1, 50, 15);
      const window = `message_created_at >= now() - make_interval(hours => $1)`;
      const [totals, channels, members, daily] = await Promise.all([
        pool.query(`SELECT count(*)::int AS messages, count(DISTINCT author_id_hash)::int AS members,
                           count(DISTINCT parent_channel_id)::int AS channels,
                           count(DISTINCT thread_id)::int AS threads,
                           count(*) FILTER (WHERE parent_message_id IS NOT NULL)::int AS replies
                    FROM rag_discord_messages WHERE ${window}`, [sinceHours]),
        pool.query(`SELECT parent_channel_name AS name, count(*)::int AS messages,
                           count(DISTINCT author_id_hash)::int AS members
                    FROM rag_discord_messages WHERE ${window}
                    GROUP BY parent_channel_name ORDER BY messages DESC LIMIT 50`, [sinceHours]),
        pool.query(`SELECT max(author_display_name) AS name, count(*)::int AS messages,
                           count(DISTINCT parent_channel_id)::int AS channels,
                           max(message_created_at) AS last_active_at
                    FROM rag_discord_messages WHERE ${window}
                    GROUP BY author_id_hash ORDER BY messages DESC LIMIT $2`, [sinceHours, topMembers]),
        pool.query(`SELECT to_char(date_trunc('day', message_created_at AT TIME ZONE 'UTC'), 'YYYY-MM-DD') AS day,
                           count(*)::int AS messages
                    FROM rag_discord_messages WHERE ${window}
                    GROUP BY 1 ORDER BY 1`, [sinceHours]),
      ]);
      return JSON.stringify({
        since_hours: sinceHours,
        totals: totals.rows[0],
        channels: channels.rows.map((r) => ({ ...r, name: `#${r.name}` })),
        top_members: members.rows.map((r) => ({ ...r, last_active_at: r.last_active_at.toISOString() })),
        messages_per_day: daily.rows,
      });
    },
  },
  {
    name: "get_thread",
    description: "Get the full conversation around a message: every message in its Discord thread, or, for channel messages, the whole reply chain (root plus all replies), in chronological order.",
    inputSchema: {
      type: "object",
      properties: {
        message_id: { type: "string", pattern: "^\\d{5,25}$", description: "Discord message ID (the last number in a message link)." },
      },
      required: ["message_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
    async run(args) {
      const messageId = String(args.message_id || "").trim();
      if (!/^\d{5,25}$/.test(messageId)) throw new ToolError("message_id must be a Discord message ID");
      const { rows: [target] } = await pool.query(
        `SELECT message_id, thread_id FROM rag_discord_messages WHERE message_id = $1`, [messageId]);
      // A thread started from a message shares that message's ID.
      let threadId = target?.thread_id ?? null;
      if (!threadId) {
        const starter = await pool.query(
          `SELECT 1 FROM rag_discord_messages WHERE thread_id = $1 LIMIT 1`, [messageId]);
        if (starter.rowCount) threadId = messageId;
      }
      if (!target && !threadId) throw new ToolError(`Message ${messageId} was not found in captured messages`);
      let rows;
      let kind;
      if (threadId) {
        kind = "discord_thread";
        ({ rows } = await pool.query(
          `SELECT ${MESSAGE_COLUMNS} FROM rag_discord_messages
           WHERE thread_id = $1 OR message_id = $1
           ORDER BY message_created_at, message_id LIMIT 301`, [threadId]));
      } else {
        kind = "reply_chain";
        ({ rows } = await pool.query(
          `WITH RECURSIVE up AS (
             SELECT message_id, parent_message_id, 0 AS depth FROM rag_discord_messages WHERE message_id = $1
             UNION ALL
             SELECT m.message_id, m.parent_message_id, up.depth + 1
             FROM rag_discord_messages m JOIN up ON m.message_id = up.parent_message_id
             WHERE up.depth < 100
           ), root AS (
             SELECT message_id FROM up ORDER BY depth DESC LIMIT 1
           ), down AS (
             SELECT message_id, 0 AS depth FROM root
             UNION ALL
             SELECT m.message_id, down.depth + 1
             FROM rag_discord_messages m JOIN down ON m.parent_message_id = down.message_id
             WHERE down.depth < 100
           )
           SELECT ${MESSAGE_COLUMNS} FROM rag_discord_messages
           WHERE message_id IN (SELECT message_id FROM down)
           ORDER BY message_created_at, message_id LIMIT 301`, [messageId]));
      }
      const result = {
        kind,
        requested_message_id: messageId,
        count: Math.min(rows.length, 300),
        messages: rows.slice(0, 300).map(formatMessage),
      };
      if (rows.length > 300) result.truncated = "Conversation has more than 300 messages; showing the first 300.";
      return fitResult(result, "messages");
    },
  },
];

const toolsByName = new Map(tools.map((t) => [t.name, t]));

// ---------- MCP (stateless streamable HTTP, JSON responses) ----------

const INSTRUCTIONS = "Read-only access to Discord messages captured live by the community RAG bot "
  + "(coverage starts 2026-07-26). Use get_activity_stats and list_channels for an overview, "
  + "get_recent_messages to read a window, search_messages for topics, and get_thread for full "
  + "conversations. Cite message links when summarizing.";

async function handleRpc(msg) {
  const isRequest = msg && typeof msg === "object" && msg.jsonrpc === "2.0" && "id" in msg;
  if (!isRequest) return null; // notifications and responses need no reply
  const reply = (result) => ({ jsonrpc: "2.0", id: msg.id, result });
  const fail = (code, message) => ({ jsonrpc: "2.0", id: msg.id, error: { code, message } });
  switch (msg.method) {
    case "initialize": {
      const requested = msg.params?.protocolVersion;
      return reply({
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "discord-insights", title: "Discord Insights", version: "1.0.0" },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return reply({});
    case "tools/list":
      return reply({ tools: tools.map(({ run, ...definition }) => definition) });
    case "tools/call": {
      const tool = toolsByName.get(msg.params?.name);
      if (!tool) return fail(-32602, `Unknown tool: ${msg.params?.name}`);
      const started = Date.now();
      try {
        const text = await tool.run(msg.params?.arguments || {});
        console.log(`tool ${tool.name} ok ${Date.now() - started}ms ${text.length} chars`);
        return reply({ content: [{ type: "text", text }] });
      } catch (err) {
        const message = err instanceof ToolError ? err.message : "Query failed";
        console.error(`tool ${tool.name} failed`, err.message);
        return reply({ content: [{ type: "text", text: message }], isError: true });
      }
    }
    default:
      return fail(-32601, `Method not found: ${msg.method}`);
  }
}

async function handleMcp(req, res) {
  const token = /^Bearer (.+)$/i.exec(req.headers.authorization || "")?.[1];
  if (!verify("access", token)) {
    return send(res, 401, { error: "invalid_token", error_description: "Missing or expired access token" }, {
      "WWW-Authenticate": `Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA_URL}"`,
    });
  }
  if (req.method !== "POST") return send(res, 405, { error: "Use POST" }, { Allow: "POST" });
  let body;
  try {
    body = JSON.parse(await readBody(req));
  } catch {
    return send(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  const replies = (await Promise.all((Array.isArray(body) ? body : [body]).map(handleRpc))).filter(Boolean);
  if (!replies.length) {
    res.writeHead(202);
    return res.end();
  }
  send(res, 200, Array.isArray(body) ? replies : replies[0]);
}

// ---------- routing ----------

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, PUBLIC_URL);
  const path = url.pathname.replace(/\/$/, "") || "/";
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id",
        "Access-Control-Max-Age": "86400",
      });
      return res.end();
    }
    if (path === "/health") return send(res, 200, { status: "ok" });
    if (path === "/.well-known/oauth-protected-resource"
        || path === "/.well-known/oauth-protected-resource/mcp") {
      return send(res, 200, protectedResourceMetadata());
    }
    if (path === "/.well-known/oauth-authorization-server"
        || path === "/.well-known/openid-configuration") {
      return send(res, 200, authServerMetadata());
    }
    if (path === "/register" && req.method === "POST") return await handleRegister(req, res);
    if (path === "/authorize" && req.method === "GET") return handleAuthorizeGet(url, res);
    if (path === "/authorize" && req.method === "POST") return await handleAuthorizePost(req, res);
    if (path === "/token" && req.method === "POST") return await handleToken(req, res);
    if (path === "/mcp") return await handleMcp(req, res);
    send(res, 404, { error: "not_found" });
  } catch (err) {
    console.error("request failed", req.method, path, err.message);
    if (!res.headersSent) send(res, err.message === "body too large" ? 413 : 500, { error: "server_error" });
  }
});

server.keepAliveTimeout = 5000;
server.listen(PORT, () => console.log(`discord-mcp listening on :${PORT}, public ${MCP_URL}`));

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => {
    server.close();
    pool.end().finally(() => process.exit(0));
  });
}
