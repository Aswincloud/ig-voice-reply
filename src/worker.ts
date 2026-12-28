// Replies to Instagram DMs from ONE allowlisted person with an ElevenLabs voice
// note. Fully on Cloudflare: a webhook in, a few fetches out, KV for state.
//
// Two ways in, same reply pipeline:
//   /webhook   Meta delivers the DM directly (Instagram API, Facebook Login route).
//              Only reaches people who hold a role on the Meta app while the app
//              is on Standard Access, so in practice: the owner's own test account.
//   /chatwoot  Chatwoot Cloud delivers the DM. Chatwoot's own reviewed Meta app
//              receives everyone's messages, and its API relays an audio
//              attachment back to Instagram as a voice note. This is the route
//              that reaches the actual friend. See src/chatwoot.ts.
//
// Token model for the Meta route: a Facebook PAGE access token for the Page linked
// to the Instagram account. Derived from a long-lived user token, it never
// expires, so there is no refresh code and no cron. /health confirms it is still
// valid with a live call. The Chatwoot route uses a Chatwoot API access token.
import type Anthropic from "@anthropic-ai/sdk";
import { pcmToWav } from "./wav.ts";
import { verifyMetaSignature } from "./verify.ts";
import { istDate, decideBudget, rollAllowance, intOr, creditsOr0, type AllowanceState } from "./budget.ts";
import { generateReply, updateProfile, REPLY_DEADLINE_MS } from "./llm.ts";
import { startClock, capped, sentAtMs, type Clock, SPEAK_AND_SEND_RESERVE_MS, SEND_RESERVE_MS, MIN_STAGE_MS, PROFILE_MIN_MS } from "./deadline.ts";
import { publicNote, publicFailure } from "./health.ts";
import {
  type ChatwootEvent, verifyChatwootSignature, safeEqual, isIncomingMessage, contactOf, instagramUsername,
  contactMatches, describeContact, sendChatwootAudio, sendChatwootNote, chatwootTokenCheck,
  describeIncoming, imagesOf, fetchImage, readCapped, fromMetaAttachments, type MetaAttachment, SEND_TIMEOUT_MS,
} from "./chatwoot.ts";

interface Env {
  KV: KVNamespace;
  // vars (wrangler.jsonc)
  PUBLIC_ORIGIN: string;
  GRAPH_API_VERSION: string;
  ELEVENLABS_MODEL_ID: string;
  REPLY_COOLDOWN_MINUTES: string;
  ANTHROPIC_MODEL: string;
  DAILY_CREDIT_LIMIT: string; // ElevenLabs credits added per IST day; 0 disables the budget
  DAILY_CREDIT_MAX: string; // unused credits carry forward, but the balance never exceeds this
  MAX_REPLY_CHARS: string;
  SIGNOFF_TEXT: string; // spoken once when the day's budget is nearly used up
  REFUSAL_TEXT: string; // spoken when Claude declines the topic
  FALLBACK_TEXT: string; // spoken when Claude is unavailable
  CHATWOOT_BASE_URL: string; // e.g. https://app.chatwoot.com
  CHATWOOT_ACCOUNT_ID: string; // the number in the Chatwoot URL, /app/accounts/<id>/
  CHATWOOT_INBOX_ID: string; // optional: only act on this inbox
  // secrets (wrangler secret put)
  ELEVENLABS_API_KEY?: string;
  ELEVENLABS_VOICE_ID?: string;
  ANTHROPIC_API_KEY?: string;
  ANTHROPIC_BASE_URL?: string;
  CF_ACCESS_CLIENT_ID?: string; // Cloudflare Access service token for litellm.aswincloud.com
  CF_ACCESS_CLIENT_SECRET?: string;
  LITELLM_VPC?: Fetcher; // Workers VPC Service binding to the tailnet-only LiteLLM (wrangler.jsonc vpc_services)
  META_APP_SECRET?: string;
  WEBHOOK_VERIFY_TOKEN?: string;
  IG_ACCESS_TOKEN?: string; // Page access token, permanent
  IG_PAGE_ID?: string; // the Facebook Page linked to the Instagram account; sends go via it
  IG_USER_ID?: string; // the Instagram business account; webhook entries carry this id
  ALLOWED_IGSID?: string; // Meta route: the one person, by Instagram-scoped id
  CHATWOOT_API_TOKEN?: string; // Profile settings -> Access Token
  CHATWOOT_WEBHOOK_TOKEN?: string; // unguessable path segment: POST /chatwoot/<token>
  CHATWOOT_WEBHOOK_SECRET?: string; // optional: the webhook's signing secret, if Chatwoot offers one
  CHATWOOT_ALLOWED_CONTACT?: string; // Chatwoot route: the one person, by Instagram username or contact id
}

const PCM_RATE = 24000; // must match output_format=pcm_24000 below
const AUDIO_TTL_S = 300; // Instagram fetches within seconds; 5 min is generous
const SEEN_TTL_S = 600; // deliveries get retried; dedupe on message id
const TOKEN_CHECK_TTL_S = 300; // /health re-validates tokens at most this often
const VERSION = "0.8.1";
const HISTORY_TURNS = 30; // messages kept per person for context
// History and the long-term profile are kept indefinitely (no KV expiry): the friend
// may not write for weeks. History is bounded by HISTORY_TURNS instead.
const PROFILE_EVERY = 10; // refresh the long-term profile every N of his messages
const USAGE_TTL_S = 45 * 86400; // long enough to roll over after a quiet stretch
const CHATWOOT_PREFIX = "/chatwoot/";
const MAX_BODY_BYTES = 1024 * 1024; // webhook deliveries are a few KB; refuse anything far larger unread
const GATEWAY_CHECK_TTL_MS = 60_000; // /health probes the LLM gateway at most this often per isolate
const UPSTREAM_CHECK_TIMEOUT_MS = 8000; // a hung upstream must not hang /health
const TTS_TIMEOUT_MS = 15_000; // the reply has 30 s in waitUntil; a hung TTS call must fail inside it
const FAILED_CHECK_TTL_S = 60; // a failed token check is re-tried sooner than a good one is re-validated (60 is KV's minimum)
// A delivery this long after the message was written is a redelivery after an
// outage (Meta retries for up to 36 hours) or a backlog. The conversation has
// moved on; a voice note answering it now would come out of nowhere.
const STALE_AFTER_MS = 30 * 60_000;
const DEFAULT_DAILY_CREDITS = 1500; // used when DAILY_CREDIT_LIMIT is set but is not a number

// ---- Meta webhook payload (only the fields used) ----------------------------
interface MessagingEvent {
  sender?: { id: string };
  recipient?: { id: string };
  timestamp?: number;
  message?: { mid?: string; text?: string; is_echo?: boolean; is_deleted?: boolean; attachments?: MetaAttachment[] };
}
interface WebhookBody {
  object?: string;
  entry?: { id?: string; time?: number; messaging?: MessagingEvent[] }[];
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/health") return health(env);

    if (url.pathname === "/webhook" && req.method === "GET") return verifyHandshake(url, env);

    if (url.pathname === "/webhook" && req.method === "POST") {
      // Verify BEFORE parsing. The signature is over the raw bytes, so read them
      // once and reuse.
      if (!env.META_APP_SECRET) return text("META_APP_SECRET not configured", 503);
      const raw = await readCapped(req, MAX_BODY_BYTES);
      if (!raw) return text("payload too large", 413);
      const ok = await verifyMetaSignature(raw, req.headers.get("x-hub-signature-256"), env.META_APP_SECRET);
      if (!ok) return text("bad signature", 401);

      let body: WebhookBody;
      try { body = JSON.parse(new TextDecoder().decode(raw)); } catch { return text("bad json", 400); }

      // Acknowledge immediately. Meta redelivers if it does not get a 2xx within
      // a few seconds, and a redelivery would mean a second voice note. The real
      // work (TTS + send) runs after the response is on the wire.
      ctx.waitUntil(processWebhook(body, env, startClock()));
      return text("ok");
    }

    if (url.pathname.startsWith(CHATWOOT_PREFIX) && req.method === "POST") {
      // Chatwoot does not sign webhooks unless a secret is configured, so the URL
      // itself carries an unguessable token. A wrong token is a plain 404: nothing
      // to probe. When a signing secret is also set, the signature must check out.
      if (!env.CHATWOOT_WEBHOOK_TOKEN) return text("CHATWOOT_WEBHOOK_TOKEN not configured", 503);
      if (!safeEqual(url.pathname.slice(CHATWOOT_PREFIX.length), env.CHATWOOT_WEBHOOK_TOKEN)) return text("not found", 404);
      const raw = await readCapped(req, MAX_BODY_BYTES);
      if (!raw) return text("payload too large", 413);
      if (env.CHATWOOT_WEBHOOK_SECRET) {
        const ok = await verifyChatwootSignature(raw, req.headers.get("x-chatwoot-timestamp"), req.headers.get("x-chatwoot-signature"), env.CHATWOOT_WEBHOOK_SECRET);
        if (!ok) return text("bad signature", 401);
      }
      let evt: ChatwootEvent;
      try { evt = JSON.parse(new TextDecoder().decode(raw)); } catch { return text("bad json", 400); }
      ctx.waitUntil(handleChatwootEvent(evt, env, startClock()).catch((e) => console.error("chatwoot event failed:", (e as Error).message)));
      return text("ok");
    }

    // HEAD too: a fetcher that checks the file before downloading it must not be told it is missing.
    if (url.pathname.startsWith("/audio/") && (req.method === "GET" || req.method === "HEAD")) return serveAudio(url.pathname.slice(7), env, req.method === "HEAD");

    return text("not found", 404);
  },
} satisfies ExportedHandler<Env>;

// ---- routes ------------------------------------------------------------------

function verifyHandshake(url: URL, env: Env): Response {
  const mode = url.searchParams.get("hub.mode");
  const token = url.searchParams.get("hub.verify_token");
  const challenge = url.searchParams.get("hub.challenge");
  if (!env.WEBHOOK_VERIFY_TOKEN) return text("WEBHOOK_VERIFY_TOKEN not configured", 503);
  if (mode !== "subscribe" || !token || !safeEqual(token, env.WEBHOOK_VERIFY_TOKEN) || !challenge) return text("forbidden", 403);
  // Meta expects the challenge echoed back as the bare body.
  return text(challenge);
}

async function serveAudio(key: string, env: Env, headOnly = false): Promise<Response> {
  if (!/^[0-9a-f-]{36}$/.test(key)) return text("not found", 404);
  const wav = await env.KV.get(`audio:${key}`, { type: "arrayBuffer" });
  if (!wav) return text("gone", 404);
  return new Response(headOnly ? null : wav, {
    headers: {
      "content-type": "audio/wav",
      "content-length": String(wav.byteLength),
      "cache-control": "no-store",
    },
  });
}

async function health(env: Env): Promise<Response> {
  const configured = {
    elevenlabs: !!(env.ELEVENLABS_API_KEY && env.ELEVENLABS_VOICE_ID),
    llm: !!env.ANTHROPIC_API_KEY,
    meta: !!(env.META_APP_SECRET && env.WEBHOOK_VERIFY_TOKEN && env.IG_ACCESS_TOKEN && env.IG_PAGE_ID && env.IG_USER_ID),
    allowlist: !!env.ALLOWED_IGSID,
    chatwoot_webhook: !!env.CHATWOOT_WEBHOOK_TOKEN,
    chatwoot_api: !!(env.CHATWOOT_BASE_URL && env.CHATWOOT_ACCOUNT_ID && env.CHATWOOT_API_TOKEN),
    chatwoot_allowlist: !!env.CHATWOOT_ALLOWED_CONTACT,
  };
  const today = istDate();
  const usage = {
    date: today,
    credits_used: creditsOr0(await env.KV.get(`usage:${today}`)),
    limit: await todaysAllowance(env, today), // today's allowance incl. carry-forward
    daily: dailyCredits(env),
    max: maxCredits(env),
    signoff_sent: !!(await env.KV.get(`signoff:${today}`)),
  };
  const notConfigured = { valid: null as boolean | null, checked_at: null as string | null, note: "not configured" };
  const token = configured.meta ? await cachedCheck(env, "health:token", () => metaTokenCheck(env)) : notConfigured;
  const chatwoot_token = configured.chatwoot_api ? await cachedCheck(env, "health:chatwoot", () => chatwootTokenCheck(env)) : notConfigured;
  // Healthy means: it can speak, and at least one route will actually reply to someone.
  const metaReady = configured.meta && configured.allowlist && token.valid === true;
  const chatwootReady = configured.chatwoot_webhook && configured.chatwoot_api && configured.chatwoot_allowlist && chatwoot_token.valid === true;
  const llm_gateway = await gatewayStatus(env);
  const ok = configured.elevenlabs && configured.llm && (metaReady || chatwootReady);
  const routes = { meta: metaReady ? "replying" : "idle", chatwoot: chatwootReady ? "replying" : "idle" };
  return new Response(JSON.stringify({ ok, version: VERSION, routes, configured, token, chatwoot_token, llm_gateway, usage_today: usage }, null, 2), {
    status: ok ? 200 : 503,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

// ---- Meta route --------------------------------------------------------------

async function processWebhook(body: WebhookBody, env: Env, clock: Clock): Promise<void> {
  if (body.object !== "instagram") return;
  for (const entry of body.entry ?? []) {
    // The Page can be linked to exactly one Instagram account, but be explicit:
    // events for any other account are not ours to answer.
    if (env.IG_USER_ID && entry.id && entry.id !== env.IG_USER_ID) continue;
    for (const evt of entry.messaging ?? []) {
      try { await handleEvent(evt, env, clock); }
      catch (e) { console.error("handleEvent failed:", (e as Error).message); }
    }
  }
}

async function handleEvent(evt: MessagingEvent, env: Env, clock: Clock): Promise<void> {
  const msg = evt.message;
  // Reactions, read receipts and postbacks arrive without a message.
  if (!msg) return;

  // Echoes are our own API sends; replying to those loops forever. The recipient
  // id of an echo is also a way to learn someone's Instagram-scoped id, so keep
  // the latest one that is not the allowlisted person. It is the owner's own
  // outbound activity.
  if (msg.is_echo) {
    const to = evt.recipient?.id;
    if (to && to !== env.ALLOWED_IGSID) {
      console.log(`echo: you sent a message to recipient id ${to}${env.ALLOWED_IGSID ? "" : " (set ALLOWED_IGSID to reply to them)"}`);
      await env.KV.put("echo:last", JSON.stringify({ recipient: to, at: new Date().toISOString() }), { expirationTtl: 7 * 86400 });
    }
    return;
  }
  // He unsent a message: Meta reports that as a message with is_deleted and no
  // text. There is nothing to answer, and answering would be a voice note out of
  // nowhere.
  if (msg.is_deleted) return;
  const from = evt.sender?.id;
  if (!from) return;

  // Discovery mode: until the allowlist is set, say who is writing and stop.
  // Once set, other senders are dropped silently and never logged.
  if (!env.ALLOWED_IGSID) {
    console.log(`discovery: message from sender id ${from} (set ALLOWED_IGSID to reply)`);
    await env.KV.put("discovery:last", JSON.stringify({ sender: from, at: new Date().toISOString() }), { expirationTtl: 7 * 86400 });
    return;
  }
  if (from !== env.ALLOWED_IGSID) return;

  if (!env.ELEVENLABS_API_KEY || !env.ELEVENLABS_VOICE_ID || !env.IG_ACCESS_TOKEN || !env.IG_PAGE_ID) {
    console.error("not configured: need ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID, IG_ACCESS_TOKEN, IG_PAGE_ID"); return;
  }
  if (isStale(evt.timestamp)) { console.log(`stale: message written ${ageMinutes(evt.timestamp)} min ago, not answered`); return; }
  if (msg.mid && !(await firstSighting(env, `seen:${msg.mid}`))) return;

  // Same treatment as the Chatwoot route: each attachment becomes a note the
  // model can read ("[sent a reel]"), and photos are shown to it for this turn.
  const sent = { content: msg.text, attachments: fromMetaAttachments(msg.attachments) };
  const images = (await Promise.all(imagesOf(sent).map(fetchImage))).filter((x) => x !== undefined);
  if (images.length) console.log(`images: ${images.length} attached for the model`);
  await replyTo(env, { key: from, label: `igsid ${from}` }, describeIncoming(sent), async (wav) => {
    // Instagram fetches the audio from us, so park it in KV briefly.
    const key = crypto.randomUUID();
    await env.KV.put(`audio:${key}`, wav, { expirationTtl: AUDIO_TTL_S });
    await sendAudio(env, from, `${env.PUBLIC_ORIGIN}/audio/${key}`, sendTimeout(clock));
  }, images, clock);
}

// ---- Chatwoot route ----------------------------------------------------------

async function handleChatwootEvent(evt: ChatwootEvent, env: Env, clock: Clock): Promise<void> {
  // Our own sends come back as message_created too (message_type outgoing), as
  // do private notes and everything the owner types in Chatwoot or in the
  // Instagram app. Only what the other person wrote is a prompt.
  if (!isIncomingMessage(evt)) return;
  const inboxId = evt.inbox?.id ?? evt.conversation?.inbox_id;
  if (env.CHATWOOT_INBOX_ID && String(inboxId) !== env.CHATWOOT_INBOX_ID) return;
  const contact = contactOf(evt);
  const conversationId = evt.conversation?.id;
  if (!contact?.id || !conversationId) return;

  // Discovery mode, same idea as the Meta route: until CHATWOOT_ALLOWED_CONTACT is
  // set, say who wrote and stop. Chatwoot knows the Instagram username, so the
  // allowlist can simply be that username; the log is here for confirmation.
  const who = describeContact(contact, evt);
  if (!env.CHATWOOT_ALLOWED_CONTACT) {
    console.log(`discovery (chatwoot): message from ${who} (set CHATWOOT_ALLOWED_CONTACT to their username or contact id to reply)`);
    await env.KV.put("discovery:chatwoot", JSON.stringify({ contact: contact.id, username: instagramUsername(contact) ?? null, name: contact.name ?? null, igsid: evt.conversation?.contact_inbox?.source_id ?? null, conversation: conversationId, at: new Date().toISOString() }), { expirationTtl: 7 * 86400 });
    return;
  }
  if (!contactMatches(contact, env.CHATWOOT_ALLOWED_CONTACT)) return;

  if (!env.ELEVENLABS_API_KEY || !env.ELEVENLABS_VOICE_ID || !env.CHATWOOT_API_TOKEN || !env.CHATWOOT_BASE_URL || !env.CHATWOOT_ACCOUNT_ID) {
    console.error("not configured: need ELEVENLABS_API_KEY, ELEVENLABS_VOICE_ID, CHATWOOT_API_TOKEN, CHATWOOT_BASE_URL, CHATWOOT_ACCOUNT_ID"); return;
  }
  if (isStale(evt.created_at)) { console.log(`stale: message written ${ageMinutes(evt.created_at)} min ago, not answered`); return; }
  if (evt.id !== undefined && !(await firstSighting(env, `seen:cw:${evt.id}`))) return;

  const incoming = describeIncoming(evt);
  // Photos go to the model as images, so she can react to what is actually in
  // them. Only for this turn: the stored history keeps the text note instead.
  const images = (await Promise.all(imagesOf(evt).map(fetchImage))).filter((x) => x !== undefined);
  if (images.length) console.log(`images: ${images.length} attached for the model`);
  await replyTo(env, { key: `cw:${contact.id}`, label: who }, incoming, async (wav, said) => {
    // Chatwoot stores the file and hands Instagram a URL to it; nothing for us to host.
    await sendChatwootAudio(env, conversationId, wav, sendTimeout(clock));
    // Leave the words next to the voice note, for the owner reading the thread
    // in Chatwoot. Private, so Instagram never sees it. Not worth failing over.
    try { await sendChatwootNote(env, conversationId, `🔊 ${said}`, sendTimeout(clock)); }
    catch (e) { console.warn("chatwoot note failed:", (e as Error).message); }
  }, images, clock);
}

// ---- the reply pipeline, shared by both routes -------------------------------

interface Person { key: string; label: string } // key: KV suffix for history/cooldown; label: for logs
type Deliver = (wav: ArrayBuffer, said: string, kind: string) => Promise<void>;

type ImageBlock = { media_type: "image/jpeg" | "image/png" | "image/gif" | "image/webp"; data: string };

// What a send may take: its usual cap, or whatever is left of the window if that is less.
function sendTimeout(clock: Clock): number {
  return capped(clock, SEND_TIMEOUT_MS, 0, MIN_STAGE_MS);
}

async function replyTo(env: Env, person: Person, incoming: string, deliver: Deliver, images: ImageBlock[], clock: Clock): Promise<void> {
  const cooldownMin = intOr(env.REPLY_COOLDOWN_MINUTES, 0);
  const lastKey = `last_reply:${person.key}`;
  if (cooldownMin > 0) {
    const last = await env.KV.get(lastKey);
    if (last && Date.now() - Number(last) < cooldownMin * 60_000) return;
  }

  // ---- daily credit budget -------------------------------------------------
  const today = istDate();
  const used = creditsOr0(await env.KV.get(`usage:${today}`));
  const limit = await todaysAllowance(env, today);
  const maxCharsVar = intOr(env.MAX_REPLY_CHARS, 160);
  const maxChars = maxCharsVar > 0 ? maxCharsVar : 160; // a typo (or a zero, or a minus sign) in the var must not disable the cap
  const signoffSent = !!(await env.KV.get(`signoff:${today}`));
  const decision = decideBudget(used, limit, maxChars, env.SIGNOFF_TEXT.length + 10, signoffSent);
  if (decision.kind === "stop") { console.log(`budget: ${used}/${limit} credits used today, staying quiet`); return; }

  // ---- what to say ---------------------------------------------------------
  let said: string;
  let kind: string;
  const histKey = `history:${person.key}`;
  let history = ((await env.KV.get(histKey, { type: "json" })) as Anthropic.MessageParam[] | null) ?? [];
  if (decision.kind === "signoff") {
    said = env.SIGNOFF_TEXT; kind = "signoff";
  } else {
    history.push({ role: "user", content: incoming });
    // The model sees the photos; the history keeps only the text note.
    const turn: Anthropic.MessageParam[] = images.length
      ? [...history.slice(0, -1), { role: "user", content: [
          ...images.map((img) => ({ type: "image" as const, source: { type: "base64" as const, media_type: img.media_type, data: img.data } })),
          { type: "text" as const, text: incoming },
        ] }]
      : history;
    const profile = (await env.KV.get(`profile:${person.key}`)) ?? "";
    // The model gets its usual deadline, less whatever the steps before it (photo
    // downloads, an earlier event in the same delivery) already used: speaking and
    // sending must still fit in what is left. With no time to think, say the
    // fallback line rather than nothing.
    const thinkMs = capped(clock, REPLY_DEADLINE_MS, SPEAK_AND_SEND_RESERVE_MS, 0);
    if (thinkMs < MIN_STAGE_MS) {
      console.warn(`claude: skipped, only ${clock.left()} ms left of the reply window`);
      said = env.FALLBACK_TEXT; kind = "fallback";
    } else {
      const r = await generateReply(env, turn, Math.min(maxChars, decision.room), profile, thinkMs);
      said = r.text; kind = r.kind;
    }
  }
  // Log the line itself. This is a one-owner bot; seeing what it said to the one
  // person it talks to is how the persona gets tuned.
  console.log(`say (${kind}, ${said.length} chars): ${said}`);

  // ---- speak it ------------------------------------------------------------
  // The sign-off is said once a day. Mark it as sent before speaking it, not
  // after: his next message often arrives while this one is still being spoken,
  // and it would find no mark and say goodbye a second time. If speaking fails,
  // the mark is taken back so the next message tries again.
  if (kind === "signoff") await env.KV.put(`signoff:${today}`, "1", { expirationTtl: USAGE_TTL_S });
  let spoken: { pcm: ArrayBuffer; cost: number };
  try {
    spoken = await tts(env, said, capped(clock, TTS_TIMEOUT_MS, SEND_RESERVE_MS, MIN_STAGE_MS));
  } catch (e) {
    if (kind === "signoff") await env.KV.delete(`signoff:${today}`);
    throw e;
  }
  const { pcm, cost } = spoken;
  // ElevenLabs has charged for this the moment TTS returns, so record it now,
  // before the send. A failed send must not leave the day's budget
  // under-reporting what was actually spent.
  // Read the counter again rather than adding to the value from before the model
  // and TTS calls: he often sends two or three messages in a row, those replies
  // overlap, and each would otherwise overwrite the other's spend with its own.
  const nowUsed = creditsOr0(await env.KV.get(`usage:${today}`)) + cost;
  await env.KV.put(`usage:${today}`, String(nowUsed), { expirationTtl: USAGE_TTL_S });

  const wav = pcmToWav(pcm, PCM_RATE);
  await deliver(wav, said, kind);

  // ---- bookkeeping that only makes sense once the friend actually got it ----
  if (kind === "reply" || kind === "refusal") {
    // Append to the history as it is now, not as it was several seconds ago when
    // this reply was started: a reply to another of his messages may have been
    // stored in between, and writing the old copy back would erase that turn.
    const latest = ((await env.KV.get(histKey, { type: "json" })) as Anthropic.MessageParam[] | null) ?? [];
    history = [...latest, { role: "user" as const, content: incoming }, { role: "assistant" as const, content: said }].slice(-HISTORY_TURNS);
    await env.KV.put(histKey, JSON.stringify(history));
  }
  if (cooldownMin > 0) await env.KV.put(lastKey, String(Date.now()), { expirationTtl: cooldownMin * 60 + 60 });
  console.log(`replied (${kind}) to ${person.label}: ${said.length} chars = ${cost} credits, ${wav.byteLength} bytes audio, ${nowUsed}/${limit} credits today`);

  // Last, because it is a second model call and the slowest step: if the Worker
  // runs out of time here, everything above is already recorded, and the count is
  // still due, so the next message tries again.
  // Every PROFILE_EVERY messages, fold what he revealed into the long-term profile.
  if (kind === "reply" || kind === "refusal") {
    const countKey = `profile_count:${person.key}`;
    const count = creditsOr0(await env.KV.get(countKey)) + 1;
    if (count >= PROFILE_EVERY && clock.left() < PROFILE_MIN_MS) {
      // Not enough of the window left for a second model call: starting one only to
      // have the runtime cut it off teaches nothing. The count stays due.
      console.log(`profile refresh put off: ${clock.left()} ms left of the reply window`);
      await env.KV.put(countKey, String(count));
    } else if (count >= PROFILE_EVERY) {
      const profileKey = `profile:${person.key}`;
      const updated = await updateProfile(env, (await env.KV.get(profileKey)) ?? "", history, capped(clock, REPLY_DEADLINE_MS, 0, MIN_STAGE_MS));
      if (updated) { await env.KV.put(profileKey, updated); console.log(`profile updated: ${updated.length} chars`); }
      await env.KV.put(countKey, "0");
    } else {
      await env.KV.put(countKey, String(count));
    }
  }
}

// Credits added per day. Unset, empty or 0 disables the budget, as documented. A
// value that is set but is not a number is a typo, and a typo must not switch the
// spending limit off: the default applies instead.
function dailyCredits(env: Env): number {
  if (!env.DAILY_CREDIT_LIMIT?.trim()) return 0;
  const n = intOr(env.DAILY_CREDIT_LIMIT, NaN);
  if (Number.isFinite(n)) return n;
  console.warn(`DAILY_CREDIT_LIMIT is not a number; using ${DEFAULT_DAILY_CREDITS}`);
  return DEFAULT_DAILY_CREDITS;
}

// The cap on the carried-forward balance. Without a usable value it is one day's worth.
function maxCredits(env: Env): number {
  const daily = dailyCredits(env);
  const n = intOr(env.DAILY_CREDIT_MAX, daily);
  return n > 0 ? n : daily;
}

// Today's allowance: the daily credits plus whatever went unspent before, capped.
async function todaysAllowance(env: Env, today: string): Promise<number> {
  const daily = dailyCredits(env);
  if (daily <= 0) return 0;
  const max = maxCredits(env);
  const prev = (await env.KV.get("allowance", { type: "json" })) as AllowanceState | null;
  if (prev?.day === today && Number.isFinite(prev.available) && prev.available > 0) return prev.available;
  const prevUsed = prev && typeof prev.day === "string" ? creditsOr0(await env.KV.get(`usage:${prev.day}`)) : 0;
  const next = rollAllowance(prev, prevUsed, today, daily, max);
  await env.KV.put("allowance", JSON.stringify(next));
  return next.available;
}

// Can the Worker reach the LLM gateway? Through the Workers VPC binding when bound (the gateway is
// tailnet-only), else over the internet. Uses LiteLLM's unauthenticated liveness endpoint.
// /health is public, so the probe is remembered briefly: polling (or hammering) it
// must not turn into a request to the private gateway every time.
interface GatewayStatus { via: string; reachable: boolean; status?: number; error?: string; checked_at?: string }
let gatewayMemo: { at: number; base: string; status: GatewayStatus } | undefined;

async function gatewayStatus(env: Env): Promise<GatewayStatus> {
  if (!env.ANTHROPIC_BASE_URL) return { via: "direct api", reachable: true };
  const now = Date.now();
  if (gatewayMemo && gatewayMemo.base === env.ANTHROPIC_BASE_URL && now - gatewayMemo.at < GATEWAY_CHECK_TTL_MS) return gatewayMemo.status;
  const status = { ...(await probeGateway(env)), checked_at: new Date(now).toISOString() };
  gatewayMemo = { at: now, base: env.ANTHROPIC_BASE_URL, status };
  return status;
}

async function probeGateway(env: Env): Promise<GatewayStatus> {
  if (!env.ANTHROPIC_BASE_URL) return { via: "direct api", reachable: true };
  const url = `${env.ANTHROPIC_BASE_URL.replace(/\/$/, "")}/health/liveliness`;
  const via = env.LITELLM_VPC ? "workers vpc" : "internet";
  try {
    const res = await (env.LITELLM_VPC ? env.LITELLM_VPC.fetch(url, { signal: AbortSignal.timeout(5000) }) : fetch(url, { signal: AbortSignal.timeout(5000) }));
    return { via, reachable: res.ok, status: res.status };
  } catch (e) {
    console.warn("gateway probe:", (e as Error).message);
    return { via, reachable: false, error: publicFailure(e) };
  }
}

// Only a message known to be old is stale: no timestamp, no opinion.
function isStale(raw: unknown): boolean {
  const at = sentAtMs(raw);
  return at !== undefined && Date.now() - at > STALE_AFTER_MS;
}

function ageMinutes(raw: unknown): number {
  return Math.round((Date.now() - (sentAtMs(raw) ?? Date.now())) / 60_000);
}

// True the first time a key is seen; false on a redelivery.
async function firstSighting(env: Env, key: string): Promise<boolean> {
  if (await env.KV.get(key)) return false;
  await env.KV.put(key, "1", { expirationTtl: SEEN_TTL_S });
  return true;
}

// Returns the audio and what ElevenLabs actually charged for it. The response
// carries `character-cost`; recording that instead of text.length keeps the
// daily budget exact. eleven_v3 has billed about half a credit per character
// on Tamil script, so counting characters over-charged the budget two-to-one.
async function tts(env: Env, textToSpeak: string, timeoutMs: number = TTS_TIMEOUT_MS): Promise<{ pcm: ArrayBuffer; cost: number }> {
  const res = await fetch(
    `https://api.elevenlabs.io/v1/text-to-speech/${env.ELEVENLABS_VOICE_ID}?output_format=pcm_${PCM_RATE}`,
    {
      method: "POST",
      headers: { "xi-api-key": env.ELEVENLABS_API_KEY!, "content-type": "application/json" },
      body: JSON.stringify({ text: textToSpeak, model_id: env.ELEVENLABS_MODEL_ID }),
      signal: AbortSignal.timeout(timeoutMs),
    },
  );
  if (!res.ok) throw new Error(`elevenlabs ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const header = Number(res.headers.get("character-cost"));
  const cost = Number.isFinite(header) && header > 0 ? header : textToSpeak.length; // fall back to counting characters
  return { pcm: await res.arrayBuffer(), cost };
}

// Instagram messaging through a linked Facebook Page uses the Messenger Platform
// endpoint on graph.facebook.com, addressed by PAGE id, with the recipient's
// Instagram-scoped id. This is the "Instagram API with Facebook Login" path.
async function sendAudio(env: Env, to: string, audioUrl: string, timeoutMs: number = SEND_TIMEOUT_MS): Promise<void> {
  const res = await fetch(`https://graph.facebook.com/${env.GRAPH_API_VERSION}/${env.IG_PAGE_ID}/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${env.IG_ACCESS_TOKEN}` },
    body: JSON.stringify({ recipient: { id: to }, message: { attachment: { type: "audio", payload: { url: audioUrl } } } }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const bodyText = await res.text();
  if (!res.ok) throw new Error(`graph send ${res.status}: ${bodyText.slice(0, 300)}`);
}

// ---- token validity ----------------------------------------------------------
// The Page token has no expiry, but it can be invalidated: resetting the app
// secret, removing the app from the Page, or a password change on the granting
// Facebook account all do it, silently. /health asks Meta whether the token still
// works. The Chatwoot token is checked the same way. Both cached briefly so a
// status-page probe every minute stays cheap.

interface CheckResult { valid: boolean | null; checked_at: string | null; note?: string }

async function cachedCheck(env: Env, cacheKey: string, run: () => Promise<{ valid: boolean; note?: string }>): Promise<CheckResult> {
  const cached = await env.KV.get(cacheKey, { type: "json" }) as CheckResult | null;
  if (cached) return cached;
  const r = await run();
  const status: CheckResult = { valid: r.valid, checked_at: new Date().toISOString(), ...(r.note ? { note: r.note } : {}) };
  // A failure is often a blip (one timeout, one 502). Remembering it as long as a
  // success would leave /health red for five minutes after the upstream recovered.
  await env.KV.put(cacheKey, JSON.stringify(status), { expirationTtl: r.valid ? TOKEN_CHECK_TTL_S : FAILED_CHECK_TTL_S });
  return status;
}

async function metaTokenCheck(env: Env): Promise<{ valid: boolean; note?: string }> {
  try {
    const res = await fetch(`https://graph.facebook.com/${env.GRAPH_API_VERSION}/${env.IG_PAGE_ID}?fields=id`, {
      headers: { authorization: `Bearer ${env.IG_ACCESS_TOKEN}` },
      signal: AbortSignal.timeout(UPSTREAM_CHECK_TIMEOUT_MS),
    });
    if (res.ok) return { valid: true };
    const body = await res.text(); // whole, so publicNote can parse it; only the log is clipped
    console.warn(`token check: meta ${res.status}: ${body.slice(0, 300)}`);
    return { valid: false, note: publicNote(res.status, body) };
  } catch (e) {
    console.warn("token check: meta:", (e as Error).message);
    return { valid: false, note: publicFailure(e) };
  }
}

// ---- helpers -----------------------------------------------------------------

function text(body: string, status = 200): Response {
  return new Response(body + (body.endsWith("\n") ? "" : "\n"), {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}
