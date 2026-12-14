// End-to-end check of OAuth + all tools.
// usage: node test_e2e.mjs <baseUrl> <passphraseFile> [threadMessageId]
import crypto from "node:crypto";
import fs from "node:fs";

const base = process.argv[2].replace(/\/$/, "");
const passphrase = fs.readFileSync(process.argv[3], "utf8").trim();
const redirect = "https://claude.ai/api/mcp/auth_callback";
const b64u = (b) => Buffer.from(b).toString("base64url");
const check = (cond, label) => { console.log(`${cond ? "PASS" : "FAIL"} ${label}`); if (!cond) process.exitCode = 1; };

// unauthenticated MCP call must 401 with resource metadata
let r = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
check(r.status === 401 && /resource_metadata=/.test(r.headers.get("www-authenticate") || ""), "401 + WWW-Authenticate");
const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
const asm = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
check(prm.authorization_servers?.[0] === asm.issuer, "metadata discovery");

// disallowed redirect host rejected
r = await fetch(asm.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"] }) });
check(r.status === 400, "foreign redirect_uri rejected");

const reg = await (await fetch(asm.registration_endpoint, { method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ client_name: "e2e", redirect_uris: [redirect], token_endpoint_auth_method: "client_secret_post" }) })).json();
check(!!reg.client_id && !!reg.client_secret, "dynamic client registration");

const verifier = b64u(crypto.randomBytes(32));
const challenge = b64u(crypto.createHash("sha256").update(verifier).digest());
const authUrl = new URL(asm.authorization_endpoint);
Object.entries({ response_type: "code", client_id: reg.client_id, redirect_uri: redirect, code_challenge: challenge,
  code_challenge_method: "S256", state: "xyz", scope: "read" }).forEach(([k, v]) => authUrl.searchParams.set(k, v));
const page = await (await fetch(authUrl)).text();
const request = /name="request" value="([^"]+)"/.exec(page)?.[1]?.replace(/&quot;/g, '"').replace(/&amp;/g, "&");
check(!!request, "consent page rendered");

r = await fetch(asm.authorization_endpoint, { method: "POST", redirect: "manual",
  body: new URLSearchParams({ request, passphrase: "wrong", action: "approve" }) });
check(r.status === 401, "wrong passphrase rejected");
r = await fetch(asm.authorization_endpoint, { method: "POST", redirect: "manual",
  body: new URLSearchParams({ request, passphrase, action: "approve" }) });
const loc = new URL(r.headers.get("location"));
check(r.status === 302 && loc.searchParams.get("state") === "xyz", "approve redirects with code+state");
const code = loc.searchParams.get("code");

const tokenBody = (extra) => new URLSearchParams({ client_id: reg.client_id, client_secret: reg.client_secret, ...extra });
r = await fetch(asm.token_endpoint, { method: "POST", body: tokenBody({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: "bad" }) });
check(r.status === 400, "bad PKCE verifier rejected");
let tok = await (await fetch(asm.token_endpoint, { method: "POST", body: tokenBody({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier }) })).json();
check(!!tok.access_token, "code exchanged for tokens");
r = await fetch(asm.token_endpoint, { method: "POST", body: tokenBody({ grant_type: "authorization_code", code, redirect_uri: redirect, code_verifier: verifier }) });
check(r.status === 400, "code reuse rejected");
tok = await (await fetch(asm.token_endpoint, { method: "POST", body: tokenBody({ grant_type: "refresh_token", refresh_token: tok.refresh_token }) })).json();
check(!!tok.access_token, "refresh grant");

let id = 0;
const rpc = async (method, params) => {
  const res = await fetch(`${base}/mcp`, { method: "POST", headers: { "content-type": "application/json",
    accept: "application/json, text/event-stream", authorization: `Bearer ${tok.access_token}` },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
  return res.json();
};
const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } });
check(init.result?.protocolVersion === "2025-06-18", "initialize");
const list = await rpc("tools/list", {});
check(list.result?.tools?.length === 5, `tools/list (${list.result?.tools?.map((t) => t.name).join(", ")})`);

const call = async (name, args) => {
  const out = await rpc("tools/call", { name, arguments: args });
  const text = out.result?.content?.[0]?.text ?? JSON.stringify(out);
  check(!out.result?.isError, `${name} ${JSON.stringify(args)} -> ${text.length} chars`);
  try { return JSON.parse(text); } catch { console.log("   ", text.slice(0, 300)); return null; }
};
const show = (o) => console.log("   ", JSON.stringify(o).slice(0, 600));

const channels = await call("list_channels", {});
if (channels) show(channels.channels.slice(0, 3));
const recent = await call("get_recent_messages", { since_hours: 168, limit: 5 });
if (recent) { show(recent.messages.slice(0, 2)); check(!!recent.messages[0]?.link, "messages have links"); }
if (recent?.next_cursor) {
  const p2 = await call("get_recent_messages", { since_hours: 168, limit: 5, cursor: recent.next_cursor });
  check(p2 && p2.messages.every((m) => m.at <= recent.messages[0].at), "pagination goes older");
}
const top = channels?.channels?.[0]?.name;
if (top) await call("get_recent_messages", { channel: top, since_hours: 720, limit: 3 });
const search = await call("search_messages", { query: "interview", limit: 3 });
if (search) show(search.messages.slice(0, 1));
await call("search_messages", { query: "\"system design\" OR google", since: "2026-09-01", limit: 3 });
const stats = await call("get_activity_stats", { since_hours: 168, top_members: 5 });
if (stats) show({ totals: stats.totals, channels: stats.channels.slice(0, 3), top: stats.top_members.slice(0, 3) });
const reply = recent?.messages?.find((m) => m.reply_to) ?? search?.messages?.find((m) => m.reply_to);
const thread = await call("get_thread", { message_id: reply?.id ?? recent?.messages?.[0]?.id ?? "123456" });
if (thread) show({ kind: thread.kind, count: thread.count });
const bad = await rpc("tools/call", { name: "get_thread", arguments: { message_id: "99999999999" } });
check(bad.result?.isError === true, "missing message returns tool error");
if (process.argv[4]) {
  const t = await call("get_thread", { message_id: process.argv[4] });
  if (t) show({ kind: t.kind, count: t.count, first: t.messages[0] });
}
