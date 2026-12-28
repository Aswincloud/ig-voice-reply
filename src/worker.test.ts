// End-to-end tests of the Worker's fetch handler, offline: KV is an in-memory map
// and every outbound call (Claude, ElevenLabs, Chatwoot, Graph API) is answered by
// a stub. These cover the wiring the unit tests cannot: who gets refused, who gets
// a voice note, and what is recorded afterwards.
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import worker from "./worker.ts";
import { sentAtMs } from "./deadline.ts";

// ---- fakes -------------------------------------------------------------------

class FakeKV {
  store = new Map<string, string | ArrayBuffer>();
  async get(key: string, opts?: { type?: string } | string): Promise<unknown> {
    const v = this.store.get(key);
    if (v === undefined) return null;
    const type = typeof opts === "string" ? opts : opts?.type;
    if (type === "json") return JSON.parse(v as string);
    return v;
  }
  async delete(key: string): Promise<void> { this.store.delete(key); this.ttls.delete(key); }
  ttls = new Map<string, number | undefined>();
  async put(key: string, value: string | ArrayBuffer, opts?: { expirationTtl?: number }): Promise<void> { this.store.set(key, value); this.ttls.set(key, opts?.expirationTtl); }
}

interface Call { url: string; method: string; headers: Headers; body: unknown }
let calls: Call[] = [];
let claude: (body: { messages: { content: unknown }[] }) => Response;
const realFetch = globalThis.fetch;
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1]);

const claudeSays = (text: string, stop_reason = "end_turn") => Response.json({
  id: "msg_test", type: "message", role: "assistant", model: "test", content: [{ type: "text", text }],
  stop_reason, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
});

beforeEach(() => {
  calls = [];
  claude = () => claudeSays("வணக்கம் டா! எப்படி இருக்க?");
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input as RequestInfo, init);
    const url = req.url;
    const isJson = (req.headers.get("content-type") ?? "").includes("json");
    const body = req.method === "GET" ? undefined : isJson ? await req.json() : await req.formData();
    calls.push({ url, method: req.method, headers: req.headers, body });
    // Matched by path, not host: the SDK honours ANTHROPIC_BASE_URL from the environment.
    if (isClaude(url)) return claude(body as { messages: { content: unknown }[] });
    if (url.startsWith("https://api.elevenlabs.io/")) return new Response(new Uint8Array(480), { headers: { "character-cost": "12" } });
    if (url.startsWith("https://cdn.example/")) return new Response(JPEG, { headers: { "content-type": "image/jpeg" } });
    if (url.startsWith("https://chatwoot.example/") || url.startsWith("https://graph.facebook.com/")) return Response.json({ id: 1 });
    return new Response("unexpected", { status: 500 });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = realFetch; Date.now = realNow; });

// The reply window is 30 s of wall-clock time. Tests that need a slow upstream
// move the clock instead of waiting: `elapse` is called from inside a stub.
const realNow = Date.now;
function elapse(ms: number): void {
  const now = Date.now;
  Date.now = () => now() + ms;
}

const isClaude = (url: string) => new URL(url).pathname.endsWith("/v1/messages");
const calledTo = (prefix: string) => calls.filter((c) => c.url.startsWith(prefix));

function makeEnv(over: Record<string, unknown> = {}) {
  return {
    KV: new FakeKV(),
    PUBLIC_ORIGIN: "https://bot.example",
    GRAPH_API_VERSION: "v24.0",
    ELEVENLABS_MODEL_ID: "eleven_v4",
    REPLY_COOLDOWN_MINUTES: "0",
    ANTHROPIC_MODEL: "claude-test",
    DAILY_CREDIT_LIMIT: "1500",
    DAILY_CREDIT_MAX: "4000",
    MAX_REPLY_CHARS: "180",
    SIGNOFF_TEXT: "bye for today",
    REFUSAL_TEXT: "not that",
    FALLBACK_TEXT: "say again?",
    CHATWOOT_BASE_URL: "https://chatwoot.example",
    CHATWOOT_ACCOUNT_ID: "2",
    CHATWOOT_INBOX_ID: "6",
    ELEVENLABS_API_KEY: "test-eleven",
    ELEVENLABS_VOICE_ID: "voice",
    ANTHROPIC_API_KEY: "test-anthropic",
    META_APP_SECRET: "test-app-secret",
    WEBHOOK_VERIFY_TOKEN: "test-verify",
    IG_ACCESS_TOKEN: "test-page-token",
    IG_PAGE_ID: "111",
    IG_USER_ID: "17841000000000000",
    ALLOWED_IGSID: "999",
    CHATWOOT_API_TOKEN: "test-chatwoot",
    CHATWOOT_WEBHOOK_TOKEN: "path-token",
    CHATWOOT_ALLOWED_CONTACT: "friend",
    ...over,
  };
}
type TestEnv = ReturnType<typeof makeEnv>;

// Runs one request and waits for the work the handler deferred with waitUntil.
async function run(env: TestEnv, req: Request): Promise<Response> {
  const pending: Promise<unknown>[] = [];
  const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p); }, passThroughOnException() {} };
  const res = await worker.fetch(req as never, env as never, ctx as never);
  await Promise.all(pending);
  return res as unknown as Response;
}

const get = (path: string) => new Request(`https://bot.example${path}`);
function metaPost(payload: unknown, secret = "test-app-secret"): Request {
  const body = JSON.stringify(payload);
  const sig = `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
  return new Request("https://bot.example/webhook", { method: "POST", headers: { "x-hub-signature-256": sig, "content-type": "application/json" }, body });
}
const dm = (from: string, text: string, mid = "m1", extra: Record<string, unknown> = {}) => ({
  object: "instagram",
  entry: [{ id: "17841000000000000", messaging: [{ sender: { id: from }, recipient: { id: "17841000000000000" }, message: { mid, text, ...extra } }] }],
});
function chatwootPost(evt: unknown, token = "path-token", headers: Record<string, string> = {}): Request {
  return new Request(`https://bot.example/chatwoot/${token}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(evt) });
}
const cwMessage = (over: Record<string, unknown> = {}) => ({
  event: "message_created", id: 501, content: "hi da", message_type: "incoming", private: false,
  sender: { id: 12, name: "Friend", additional_attributes: { social_instagram_user_name: "friend" } },
  conversation: { id: 77, inbox_id: 6 }, inbox: { id: 6 },
  ...over,
});

// ---- refusing ----------------------------------------------------------------

test("webhook handshake echoes the challenge only for the right verify token", async () => {
  const env = makeEnv();
  const ok = await run(env, get("/webhook?hub.mode=subscribe&hub.verify_token=test-verify&hub.challenge=abc123"));
  assert.equal(ok.status, 200);
  assert.equal((await ok.text()).trim(), "abc123");
  assert.equal((await run(env, get("/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=abc123"))).status, 403);
  assert.equal((await run(env, get("/webhook?hub.mode=subscribe&hub.challenge=abc123"))).status, 403);
  assert.equal((await run(env, get("/webhook?hub.mode=other&hub.verify_token=test-verify&hub.challenge=abc123"))).status, 403);
});

test("an unsigned or wrongly signed webhook POST is refused and nothing is sent", async () => {
  const env = makeEnv();
  const unsigned = new Request("https://bot.example/webhook", { method: "POST", body: JSON.stringify(dm("999", "hi")) });
  assert.equal((await run(env, unsigned)).status, 401);
  assert.equal((await run(env, metaPost(dm("999", "hi"), "some-other-secret"))).status, 401);
  assert.equal(calls.length, 0);
});

test("webhook routes answer 503 until their secret is configured", async () => {
  const env = makeEnv({ META_APP_SECRET: undefined, WEBHOOK_VERIFY_TOKEN: undefined, CHATWOOT_WEBHOOK_TOKEN: undefined });
  assert.equal((await run(env, metaPost(dm("999", "hi")))).status, 503);
  assert.equal((await run(env, get("/webhook?hub.mode=subscribe&hub.verify_token=x&hub.challenge=y"))).status, 503);
  assert.equal((await run(env, chatwootPost(cwMessage(), ""))).status, 503);
});

test("an oversized webhook body is refused with 413 before it is processed", async () => {
  const env = makeEnv();
  const big = "x".repeat(1024 * 1024 + 1);
  const declared = new Request("https://bot.example/webhook", { method: "POST", headers: { "content-length": String(big.length) }, body: big });
  assert.equal((await run(env, declared)).status, 413);
  // No content-length to trust: the cap is enforced while reading.
  const streamed = new Request("https://bot.example/chatwoot/path-token", {
    method: "POST",
    body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(big)); c.close(); } }),
    duplex: "half",
  } as RequestInit);
  assert.equal((await run(env, streamed)).status, 413);
  assert.equal(calls.length, 0);
});

test("a wrong Chatwoot path token is a plain 404", async () => {
  const env = makeEnv();
  const res = await run(env, chatwootPost(cwMessage(), "not-the-token"));
  assert.equal(res.status, 404);
  assert.equal(calls.length, 0);
});

test("with a signing secret set, an unsigned Chatwoot delivery is refused", async () => {
  const env = makeEnv({ CHATWOOT_WEBHOOK_SECRET: "whsec" });
  assert.equal((await run(env, chatwootPost(cwMessage()))).status, 401);
  const body = JSON.stringify(cwMessage());
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = `sha256=${createHmac("sha256", "whsec").update(`${ts}.${body}`).digest("hex")}`;
  const signed = await run(env, chatwootPost(cwMessage(), "path-token", { "x-chatwoot-timestamp": ts, "x-chatwoot-signature": sig }));
  assert.equal(signed.status, 200);
  assert.equal(calledTo("https://api.elevenlabs.io/").length, 1);
});

test("unknown paths and malformed audio keys are 404", async () => {
  const env = makeEnv();
  for (const path of ["/", "/nope", "/audio/../etc/passwd", "/audio/00000000-0000-0000-0000-000000000000", "/chatwoot/path-token"]) {
    assert.equal((await run(env, get(path))).status, 404, path);
  }
});

// ---- Meta route ----------------------------------------------------------------

test("Meta route: the allowlisted person gets a voice note that Instagram can fetch", async () => {
  const env = makeEnv();
  const res = await run(env, metaPost(dm("999", "hi da")));
  assert.equal(res.status, 200);

  const [tts] = calledTo("https://api.elevenlabs.io/");
  assert.equal((tts.body as { text: string }).text, "வணக்கம் டா! எப்படி இருக்க?");
  const [send] = calledTo("https://graph.facebook.com/v24.0/111/messages");
  const sent = send.body as { recipient: { id: string }; message: { attachment: { type: string; payload: { url: string } } } };
  assert.equal(sent.recipient.id, "999");
  assert.equal(sent.message.attachment.type, "audio");
  assert.match(sent.message.attachment.payload.url, /^https:\/\/bot\.example\/audio\/[0-9a-f-]{36}$/);

  const audio = await run(env, get(new URL(sent.message.attachment.payload.url).pathname));
  assert.equal(audio.status, 200);
  assert.equal(audio.headers.get("content-type"), "audio/wav");
  const wav = new Uint8Array(await audio.arrayBuffer());
  assert.equal(wav.byteLength, 44 + 480);
  assert.equal(new TextDecoder().decode(wav.slice(0, 4)), "RIFF");

  const history = await env.KV.get("history:999", { type: "json" });
  assert.deepEqual(history, [{ role: "user", content: "hi da" }, { role: "assistant", content: "வணக்கம் டா! எப்படி இருக்க?" }]);
});

test("Meta route: a redelivery of the same message id is answered once", async () => {
  const env = makeEnv();
  await run(env, metaPost(dm("999", "hi da", "same-mid")));
  await run(env, metaPost(dm("999", "hi da", "same-mid")));
  assert.equal(calledTo("https://api.elevenlabs.io/").length, 1);
  assert.equal(calledTo("https://graph.facebook.com/").length, 1);
});

test("Meta route: other senders, echoes and other accounts are dropped", async () => {
  const env = makeEnv();
  await run(env, metaPost(dm("12345", "hello")));
  await run(env, metaPost(dm("999", "my own send", "m2", { is_echo: true })));
  const otherAccount = dm("999", "hi");
  otherAccount.entry[0].id = "17841999999999999";
  await run(env, metaPost(otherAccount));
  await run(env, metaPost({ object: "page", entry: dm("999", "hi").entry }));
  assert.equal(calls.length, 0);
  assert.equal(await env.KV.get("history:12345"), null);
});

test("Meta route: discovery mode records the sender and replies to nobody", async () => {
  const env = makeEnv({ ALLOWED_IGSID: undefined });
  await run(env, metaPost(dm("4242", "hello")));
  assert.equal(calls.length, 0);
  assert.equal(((await env.KV.get("discovery:last", { type: "json" })) as { sender: string }).sender, "4242");
});

test("Meta route: an absurdly long message is clipped before it reaches the model or the history", async () => {
  const env = makeEnv();
  await run(env, metaPost(dm("999", "அ".repeat(50_000))));
  const [{ content }] = (await env.KV.get("history:999", { type: "json" })) as { content: string }[];
  assert.ok(content.length <= 2001, `stored ${content.length} chars`);
});

test("Meta route: an unsent message is not answered", async () => {
  const env = makeEnv();
  const unsent = dm("999", "", "m-unsent", { is_deleted: true });
  delete (unsent.entry[0].messaging[0].message as { text?: string }).text;
  await run(env, metaPost(unsent));
  assert.equal(calls.length, 0);
  assert.equal(await env.KV.get("history:999"), null);
});

test("Meta route: a photo goes to the model as an image, other attachments as a note", async () => {
  const env = makeEnv();
  let seen: unknown;
  claude = (body) => { seen = body.messages.at(-1)!.content; return claudeSays("அழகா இருக்கு டா!"); };
  await run(env, metaPost(dm("999", "", "m-photo", { attachments: [{ type: "image", payload: { url: "https://cdn.example/p.jpg" } }] })));
  const blocks = seen as { type: string; text?: string }[];
  assert.deepEqual(blocks.map((b) => b.type), ["image", "text"]);
  assert.equal(blocks[1].text, "[sent a photo]");

  await run(env, metaPost(dm("999", "idhu paru", "m-reel", { attachments: [{ type: "reel", payload: { url: "https://cdn.example/r.mp4" } }] })));
  assert.equal(seen, "[sent a reel] idhu paru");
  assert.equal(calledTo("https://cdn.example/r.mp4").length, 0); // only photos are downloaded
  const history = (await env.KV.get("history:999", { type: "json" })) as { content: string }[];
  assert.deepEqual(history.filter((_, i) => i % 2 === 0).map((m) => m.content), ["[sent a photo]", "[sent a reel] idhu paru"]);
});

// ---- Chatwoot route ------------------------------------------------------------

test("Chatwoot route: the allowlisted contact gets an audio attachment and a private note", async () => {
  const env = makeEnv();
  const res = await run(env, chatwootPost(cwMessage()));
  assert.equal(res.status, 200);
  const posts = calledTo("https://chatwoot.example/api/v1/accounts/2/conversations/77/messages");
  assert.equal(posts.length, 2);
  const form = posts[0].body as FormData;
  assert.equal(form.get("message_type"), "outgoing");
  assert.equal((form.get("attachments[]") as File).type, "audio/wav");
  assert.equal(posts[0].headers.get("api_access_token"), "test-chatwoot");
  assert.deepEqual(posts[1].body, { content: "🔊 வணக்கம் டா! எப்படி இருக்க?", message_type: "outgoing", private: true });
  // What ElevenLabs said it charged (the character-cost header) is what the budget records.
  const usageKey = [...env.KV.store.keys()].find((k) => k.startsWith("usage:"))!;
  assert.equal(await env.KV.get(usageKey), "12");
});

test("Chatwoot route: other contacts, other inboxes, outgoing messages and private notes are ignored", async () => {
  const env = makeEnv();
  await run(env, chatwootPost(cwMessage({ id: 1, sender: { id: 13, additional_attributes: { social_instagram_user_name: "stranger" } } })));
  await run(env, chatwootPost(cwMessage({ id: 2, inbox: { id: 9 }, conversation: { id: 77, inbox_id: 9 } })));
  await run(env, chatwootPost(cwMessage({ id: 3, message_type: "outgoing" })));
  await run(env, chatwootPost(cwMessage({ id: 4, private: true })));
  await run(env, chatwootPost(cwMessage({ id: 5, event: "conversation_updated" })));
  assert.equal(calls.length, 0);
});

test("Chatwoot route: a photo goes to the model as an image, the history keeps only the note", async () => {
  const env = makeEnv();
  let seen: unknown;
  claude = (body) => { seen = body.messages.at(-1)!.content; return claudeSays("அழகா இருக்கு டா!"); };
  await run(env, chatwootPost(cwMessage({ content: "", attachments: [{ file_type: "image", data_url: "https://cdn.example/p.jpg" }] })));
  const blocks = seen as { type: string; source?: { media_type: string } }[];
  assert.deepEqual(blocks.map((b) => b.type), ["image", "text"]);
  assert.equal(blocks[0].source!.media_type, "image/jpeg");
  const history = (await env.KV.get("history:cw:12", { type: "json" })) as { content: string }[];
  assert.equal(history[0].content, "[sent a photo]");
});

test("Chatwoot route: a photo the model rejects is answered from the text note, not the fallback line", async () => {
  const env = makeEnv();
  const attempts: string[][] = [];
  claude = (body) => {
    const last = body.messages.at(-1)!.content;
    const types = Array.isArray(last) ? (last as { type: string }[]).map((b) => b.type) : ["string"];
    attempts.push(types);
    return types.includes("image")
      ? Response.json({ type: "error", error: { type: "invalid_request_error", message: "Could not process image" } }, { status: 400 })
      : claudeSays("என்ன அனுப்பின டா?");
  };
  await run(env, chatwootPost(cwMessage({ content: "paaru", attachments: [{ file_type: "image", data_url: "https://cdn.example/p.jpg" }] })));
  assert.equal(attempts.length, 2);
  assert.ok(attempts[0].includes("image"));
  assert.ok(!attempts[1].includes("image"));
  assert.equal((calledTo("https://api.elevenlabs.io/")[0].body as { text: string }).text, "என்ன அனுப்பின டா?");
});

test("Chatwoot route: a photo link that is not https is never fetched", async () => {
  const env = makeEnv();
  await run(env, chatwootPost(cwMessage({ attachments: [{ file_type: "image", data_url: "http://169.254.169.254/latest/meta-data" }] })));
  assert.equal(calls.filter((c) => c.url.includes("169.254")).length, 0);
  assert.equal(calledTo("https://api.elevenlabs.io/").length, 1); // still replies, from the text note
});

test("Chatwoot route: a photo link that redirects away from https is not followed", async () => {
  const env = makeEnv();
  const stub = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === "https://cdn.example/moved.jpg") { calls.push({ url, method: "GET", headers: new Headers(), body: undefined }); return new Response(null, { status: 302, headers: { location: "http://internal.example/secret" } }); }
    if (url === "https://cdn.example/hop.jpg") { calls.push({ url, method: "GET", headers: new Headers(), body: undefined }); return new Response(null, { status: 302, headers: { location: "/p.jpg" } }); }
    return stub(input, init);
  }) as typeof fetch;
  let seen: unknown;
  claude = (body) => { seen = body.messages.at(-1)!.content; return claudeSays("சரி டா!"); };

  await run(env, chatwootPost(cwMessage({ id: 1, content: "", attachments: [{ file_type: "image", data_url: "https://cdn.example/moved.jpg" }] })));
  assert.equal(calls.filter((c) => c.url.includes("internal.example")).length, 0);
  assert.equal(seen, "[sent a photo]"); // answered from the note

  // A redirect that stays on https is still followed, so a CDN that moves a file keeps working.
  await run(env, chatwootPost(cwMessage({ id: 2, content: "", attachments: [{ file_type: "image", data_url: "https://cdn.example/hop.jpg" }] })));
  assert.equal(calledTo("https://cdn.example/p.jpg").length, 1);
  assert.deepEqual((seen as unknown as { type: string }[]).map((b) => b.type), ["image", "text"]);
});

// ---- pipeline ------------------------------------------------------------------

test("when Claude is down the fallback line is spoken and the history is left alone", async () => {
  const env = makeEnv();
  claude = () => new Response("upstream down", { status: 400 });
  await run(env, chatwootPost(cwMessage()));
  assert.equal((calledTo("https://api.elevenlabs.io/")[0].body as { text: string }).text, "say again?");
  assert.equal(await env.KV.get("history:cw:12"), null);
});

test("when the day's budget is nearly spent the sign-off is spoken once, then silence", async () => {
  const env = makeEnv({ DAILY_CREDIT_LIMIT: "100", DAILY_CREDIT_MAX: "100" });
  await run(env, chatwootPost(cwMessage({ id: 1 })));
  assert.equal((calledTo("https://api.elevenlabs.io/")[0].body as { text: string }).text, "bye for today");
  assert.equal(calls.filter((c) => isClaude(c.url)).length, 0);
  await run(env, chatwootPost(cwMessage({ id: 2 })));
  assert.equal(calledTo("https://api.elevenlabs.io/").length, 1);
});

test("a budget var that is not a number does not switch the budget off", async () => {
  // The day's credits are already spent; a typo in the cap must not reopen the tap.
  const env = makeEnv({ DAILY_CREDIT_LIMIT: "100", DAILY_CREDIT_MAX: "lots" });
  const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
  await env.KV.put(`usage:${today}`, "100");
  for (const id of [1, 2, 3]) await run(env, chatwootPost(cwMessage({ id })));
  assert.equal(calledTo("https://api.elevenlabs.io/").length, 0);
  assert.equal(((await env.KV.get("allowance", { type: "json" })) as { available: number }).available, 100);

  // A typo in the daily amount falls back to the default instead of to "no limit".
  const typo = makeEnv({ DAILY_CREDIT_LIMIT: "15oo" });
  const body = (await (await run(typo, get("/health"))).json()) as { usage_today: { daily: number; limit: number } };
  assert.equal(body.usage_today.daily, 15);
  const words = makeEnv({ DAILY_CREDIT_LIMIT: "plenty" });
  const h = (await (await run(words, get("/health"))).json()) as { usage_today: { daily: number; limit: number } };
  assert.deepEqual([h.usage_today.daily, h.usage_today.limit], [1500, 1500]);
});

test("a stored allowance that is not a number is rebuilt, not read as unlimited", async () => {
  const env = makeEnv({ DAILY_CREDIT_LIMIT: "100", DAILY_CREDIT_MAX: "100" });
  const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
  await env.KV.put("allowance", JSON.stringify({ day: today, available: null }));
  await env.KV.put(`usage:${today}`, "100");
  await run(env, chatwootPost(cwMessage()));
  assert.equal(calledTo("https://api.elevenlabs.io/").length, 0);
});

test("the reply is recorded before the long-term profile is refreshed", async () => {
  const env = makeEnv({ REPLY_COOLDOWN_MINUTES: "60" });
  await env.KV.put("profile_count:cw:12", "9");
  let n = 0;
  // Second model call is the profile refresh. Check what is already on record when it starts.
  let recordedFirst = false;
  claude = () => {
    if (++n === 2) recordedFirst = env.KV.store.has("last_reply:cw:12") && env.KV.store.has("history:cw:12");
    return claudeSays(n === 1 ? "வணக்கம் டா!" : "- likes tea");
  };
  await run(env, chatwootPost(cwMessage()));
  assert.equal(n, 2);
  assert.ok(recordedFirst);
  assert.equal(await env.KV.get("profile:cw:12"), "- likes tea");
  assert.equal(await env.KV.get("profile_count:cw:12"), "0");
});

test("two messages in a row: both turns are kept and both replies are counted", async () => {
  const env = makeEnv();
  // The replies overlap: the second is started (and has read the history and the
  // usage counter) before the first is stored, and finishes after it.
  let started = 0;
  let secondStarted!: () => void;
  let firstStored!: () => void;
  const second = new Promise<void>((r) => { secondStarted = r; });
  const first = new Promise<void>((r) => { firstStored = r; });
  const stub = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (isClaude(String(input instanceof Request ? input.url : input))) {
      if (++started === 1) await second; else { secondStarted(); await first; }
    }
    return stub(input, init);
  }) as typeof fetch;
  claude = (body) => claudeSays(`reply to ${body.messages.at(-1)!.content}`);

  const one = run(env, chatwootPost(cwMessage({ id: 1, content: "one" }))).then(firstStored);
  const two = run(env, chatwootPost(cwMessage({ id: 2, content: "two" })));
  await Promise.all([one, two]);
  const history = (await env.KV.get("history:cw:12", { type: "json" })) as { role: string; content: string }[];
  assert.deepEqual(history.map((m) => m.content), ["one", "reply to one", "two", "reply to two"]);
  const today = new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
  assert.equal(await env.KV.get(`usage:${today}`), "24"); // 12 credits each, neither overwritten
});

test("a cooldown suppresses a second reply inside the window", async () => {
  const env = makeEnv({ REPLY_COOLDOWN_MINUTES: "60" });
  await run(env, chatwootPost(cwMessage({ id: 1 })));
  await run(env, chatwootPost(cwMessage({ id: 2 })));
  assert.equal(calledTo("https://api.elevenlabs.io/").length, 1);
});

// ---- /health -------------------------------------------------------------------

test("/health is 200 when a route can reply, and checks each token once per cache window", async () => {
  const env = makeEnv();
  const first = await run(env, get("/health"));
  assert.equal(first.status, 200);
  const body = (await first.json()) as { ok: boolean; routes: Record<string, string>; token: { valid: boolean } };
  assert.equal(body.ok, true);
  assert.deepEqual(body.routes, { meta: "replying", chatwoot: "replying" });
  await run(env, get("/health"));
  assert.equal(calledTo("https://graph.facebook.com/").length, 1);
  assert.equal(calledTo("https://chatwoot.example/").length, 1);
});

test("/health never echoes a secret", async () => {
  const env = makeEnv();
  const raw = await (await run(env, get("/health"))).text();
  for (const secret of ["test-eleven", "test-anthropic", "test-app-secret", "test-verify", "test-page-token", "test-chatwoot", "path-token"]) {
    assert.ok(!raw.includes(secret), secret);
  }
});

test("/health reports a failed check by status and code, without the upstream's own words", async () => {
  const env = makeEnv({ ANTHROPIC_BASE_URL: "https://gateway-down.example" });
  const stub = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://graph.facebook.com/")) return Response.json({ error: { message: "Error validating access token for user 1000123 on app 555", type: "OAuthException", code: 190, error_subcode: 460, fbtrace_id: "AbCdEf123", error_user_msg: "x".repeat(400) } }, { status: 400 });
    if (url.startsWith("https://chatwoot.example/")) return new Response("<html>nginx at 10.0.0.7 says no</html>", { status: 502 });
    if (url.startsWith("https://gateway-down.example/")) throw new Error("connect ECONNREFUSED 192.168.0.121:443");
    return stub(input, init);
  }) as typeof fetch;
  const res = await run(env, get("/health"));
  const raw = await res.text();
  const body = JSON.parse(raw) as { token: { valid: boolean; note: string }; chatwoot_token: { note: string }; llm_gateway: { reachable: boolean; error: string } };
  assert.equal(res.status, 503);
  assert.equal(body.token.note, "HTTP 400 OAuthException code 190 subcode 460");
  assert.equal(body.chatwoot_token.note, "HTTP 502");
  assert.deepEqual([body.llm_gateway.reachable, body.llm_gateway.error], [false, "unreachable"]);
  for (const leaked of ["1000123", "AbCdEf123", "10.0.0.7", "192.168", "nginx"]) assert.ok(!raw.includes(leaked), leaked);
});

test("/health is 503 before anything is configured", async () => {
  const env = makeEnv({ ELEVENLABS_API_KEY: undefined, ANTHROPIC_API_KEY: undefined });
  assert.equal((await run(env, get("/health"))).status, 503);
});

test("/health probes the LLM gateway at most once per minute, however often it is polled", async () => {
  const env = makeEnv({ ANTHROPIC_BASE_URL: "https://gateway.example" });
  let probes = 0;
  const stubbed = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith("https://gateway.example/health/liveliness")) { probes++; return new Response("ok"); }
    return stubbed(input, init);
  }) as typeof fetch;
  for (let i = 0; i < 5; i++) {
    const body = (await (await run(env, get("/health"))).json()) as { llm_gateway: { reachable: boolean; via: string } };
    assert.deepEqual([body.llm_gateway.reachable, body.llm_gateway.via], [true, "internet"]);
  }
  assert.equal(probes, 1);
});

// ---- the 30-second reply window ------------------------------------------------

test("when the photos used up the window, the fallback line is spoken instead of nothing", async () => {
  const env = makeEnv();
  const stub = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith("https://cdn.example/")) elapse(20_000); // a very slow CDN
    return stub(input, init);
  }) as typeof fetch;
  await run(env, metaPost(dm("999", "", "m-slow", { attachments: [{ type: "image", payload: { url: "https://cdn.example/p.jpg" } }] })));
  assert.equal(calls.filter((c) => isClaude(c.url)).length, 0); // no time left to think
  const [tts] = calledTo("https://api.elevenlabs.io/");
  assert.equal((tts.body as { text: string }).text, "say again?");
  assert.equal(calledTo("https://graph.facebook.com/v24.0/111/messages").length, 1);
});

test("a slow reply leaves the long-term profile for next time instead of starting a call that cannot finish", async () => {
  const env = makeEnv();
  await env.KV.put("profile_count:cw:12", "9");
  let n = 0;
  claude = () => { n++; elapse(15_000); return claudeSays("வணக்கம் டா!"); };
  const stub = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith("https://api.elevenlabs.io/")) elapse(9_000);
    return stub(input, init);
  }) as typeof fetch;
  await run(env, chatwootPost(cwMessage()));
  assert.equal(n, 1); // the reply, and no profile call
  assert.equal(calledTo("https://chatwoot.example/api/v1/accounts/2/conversations/77/messages").length, 2); // still delivered
  assert.equal(await env.KV.get("profile_count:cw:12"), "10"); // still due
  // The next message, answered quickly, does the refresh.
  claude = () => claudeSays(++n === 2 ? "சரி டா!" : "- likes tea");
  globalThis.fetch = stub;
  Date.now = realNow;
  await run(env, chatwootPost(cwMessage({ id: 502 })));
  assert.equal(await env.KV.get("profile:cw:12"), "- likes tea");
  assert.equal(await env.KV.get("profile_count:cw:12"), "0");
});

// ---- small things ----------------------------------------------------------------

test("HEAD on a voice note answers like GET, without the body", async () => {
  const env = makeEnv();
  await run(env, metaPost(dm("999", "hi da")));
  const [send] = calledTo("https://graph.facebook.com/v24.0/111/messages");
  const path = new URL((send.body as { message: { attachment: { payload: { url: string } } } }).message.attachment.payload.url).pathname;
  const head = await run(env, new Request(`https://bot.example${path}`, { method: "HEAD" }));
  assert.equal(head.status, 200);
  assert.equal(head.headers.get("content-type"), "audio/wav");
  assert.equal(head.headers.get("content-length"), String(44 + 480));
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  assert.equal((await run(env, new Request("https://bot.example/audio/00000000-0000-0000-0000-000000000000", { method: "HEAD" }))).status, 404);
  assert.equal((await run(env, new Request(`https://bot.example${path}`, { method: "DELETE" }))).status, 404);
});

test("/health remembers a failed token check for a minute, a good one for five", async () => {
  const env = makeEnv();
  const stub = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith("https://chatwoot.example/")) return new Response("bad gateway", { status: 502 });
    return stub(input, init);
  }) as typeof fetch;
  await run(env, get("/health"));
  assert.equal(env.KV.ttls.get("health:token"), 300);
  assert.equal(env.KV.ttls.get("health:chatwoot"), 60);
});

test("a MAX_REPLY_CHARS that is not a positive number falls back to the default cap", async () => {
  for (const bad of ["-5", "0", "lots", ""]) {
    const env = makeEnv({ MAX_REPLY_CHARS: bad });
    claude = () => claudeSays(`${"அ".repeat(100)}. ${"ஆ".repeat(100)}.`);
    await run(env, metaPost(dm("999", "hi", `m-${bad}`)));
    const [tts] = calledTo("https://api.elevenlabs.io/").slice(-1);
    assert.equal((tts.body as { text: string }).text, `${"அ".repeat(100)}.`, bad);
  }
});

// ---- late deliveries and the once-a-day sign-off -----------------------------------

const withTimestamp = (payload: ReturnType<typeof dm>, timestamp: number) => {
  payload.entry[0].messaging[0] = { ...payload.entry[0].messaging[0], timestamp } as never;
  return payload;
};

test("Meta route: a delivery long after the message was written is not answered", async () => {
  const env = makeEnv();
  await run(env, metaPost(withTimestamp(dm("999", "hi da", "m-old"), Date.now() - 3 * 3600_000)));
  assert.equal(calls.length, 0);
  // Not marked as seen and not in the history: it was simply too late.
  assert.equal(await env.KV.get("history:999"), null);
  await run(env, metaPost(withTimestamp(dm("999", "hi da", "m-new"), Date.now() - 20_000)));
  assert.equal(calledTo("https://graph.facebook.com/v24.0/111/messages").length, 1);
});

test("Chatwoot route: a late delivery is not answered; a missing or odd timestamp is", async () => {
  const env = makeEnv();
  const old = Date.now() - 2 * 3600_000;
  await run(env, chatwootPost(cwMessage({ id: 601, created_at: Math.floor(old / 1000) })));
  await run(env, chatwootPost(cwMessage({ id: 602, created_at: new Date(old).toISOString() })));
  assert.equal(calls.length, 0);
  await run(env, chatwootPost(cwMessage({ id: 603, created_at: new Date().toISOString() })));
  await run(env, chatwootPost(cwMessage({ id: 604, created_at: "soon" })));
  await run(env, chatwootPost(cwMessage({ id: 605, created_at: Math.floor(Date.now() / 1000) })));
  assert.equal(calledTo("https://api.elevenlabs.io/").length, 3);
});

test("sentAtMs reads milliseconds, seconds and ISO strings, and nothing else", () => {
  assert.equal(sentAtMs(1798502400000), 1798502400000);
  assert.equal(sentAtMs(1798502400), 1798502400000);
  assert.equal(sentAtMs("1798502400"), 1798502400000);
  assert.equal(sentAtMs("2026-12-29T00:00:00.000Z"), Date.parse("2026-12-29T00:00:00.000Z"));
  for (const bad of [undefined, null, "", "soon", 0, -5, NaN, {}, []]) assert.equal(sentAtMs(bad), undefined);
});

test("a message that arrives while the sign-off is being spoken does not get a second sign-off", async () => {
  const env = makeEnv({ DAILY_CREDIT_LIMIT: "100", DAILY_CREDIT_MAX: "100" });
  const stub = globalThis.fetch;
  let nested = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith("https://api.elevenlabs.io/") && !nested) {
      nested = true;
      await run(env, metaPost(dm("999", "are you there?", "m-second"))); // his next message, mid-speech
    }
    return stub(input, init);
  }) as typeof fetch;
  await run(env, metaPost(dm("999", "hi", "m-first")));
  const spoken = calledTo("https://api.elevenlabs.io/").map((c) => (c.body as { text: string }).text);
  assert.deepEqual(spoken, ["bye for today"]);
});

test("a sign-off that could not be spoken is tried again on the next message", async () => {
  const env = makeEnv({ DAILY_CREDIT_LIMIT: "100", DAILY_CREDIT_MAX: "100" });
  const stub = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).startsWith("https://api.elevenlabs.io/")) return new Response("busy", { status: 503 });
    return stub(input, init);
  }) as typeof fetch;
  await run(env, metaPost(dm("999", "hi", "m-a")));
  assert.equal(calledTo("https://graph.facebook.com/").length, 0);
  globalThis.fetch = stub;
  await run(env, metaPost(dm("999", "hi again", "m-b")));
  assert.equal(calledTo("https://graph.facebook.com/v24.0/111/messages").length, 1);
  await run(env, metaPost(dm("999", "hello?", "m-c")));
  assert.equal(calledTo("https://graph.facebook.com/v24.0/111/messages").length, 1); // once
});
