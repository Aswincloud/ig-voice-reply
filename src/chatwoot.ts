// The Chatwoot side of the bridge.
//
// Why it exists: a Meta app on Standard Access only receives Instagram messages
// from people who hold a role on the app. Chatwoot Cloud connects the Instagram
// account through Chatwoot's own reviewed app, so it receives everyone's messages
// and can reply to anyone. Point a Chatwoot account webhook at this Worker and
// reply through Chatwoot's API; Chatwoot relays an `audio/*` attachment to
// Instagram as a voice note (Instagram::BaseSendService#attachment_message_params).
import { hex } from "./verify.ts";
import { publicNote, publicFailure } from "./health.ts";

// ---- webhook payload (only the fields used) ---------------------------------
export interface ChatwootContact {
  id?: number;
  name?: string | null;
  identifier?: string | null;
  additional_attributes?: {
    social_profiles?: { instagram?: string };
    social_instagram_user_name?: string;
    [k: string]: unknown;
  } | null;
}
export interface ChatwootAttachment {
  file_type?: string; // image | audio | video | file | ig_reel | ig_post | ig_story | story_mention | share | ...
  content_type?: string;
  data_url?: string; // for Instagram: Meta's signed CDN URL, fetchable without auth
  file_size?: number;
}
export interface ChatwootEvent {
  event?: string;
  id?: number;
  content?: string | null;
  message_type?: string | number; // "incoming" | "outgoing" | "template" (0 | 1 | 2 in older payloads)
  private?: boolean;
  created_at?: number | string; // when the message was written: unix seconds, or an ISO string
  content_type?: string;
  attachments?: ChatwootAttachment[];
  sender?: ChatwootContact;
  conversation?: {
    id?: number;
    inbox_id?: number;
    status?: string;
    channel?: string;
    contact_inbox?: { source_id?: string }; // for Instagram this is the IGSID
    meta?: { sender?: ChatwootContact };
  };
  inbox?: { id?: number; name?: string };
  account?: { id?: number; name?: string };
}

export interface ChatwootEnv {
  CHATWOOT_BASE_URL: string;
  CHATWOOT_ACCOUNT_ID: string;
  CHATWOOT_API_TOKEN?: string;
}

// A message someone wrote to us, as opposed to our own sends (also delivered as
// message_created, with message_type outgoing), private notes, and other events.
export function isIncomingMessage(evt: ChatwootEvent): boolean {
  if (evt.event !== "message_created") return false;
  if (evt.private) return false;
  return evt.message_type === "incoming" || evt.message_type === 0;
}

// On an incoming message the sender is the contact. Fall back to the
// conversation's contact for payload variants that omit sender.
export function contactOf(evt: ChatwootEvent): ChatwootContact | undefined {
  return evt.sender?.id !== undefined ? evt.sender : evt.conversation?.meta?.sender;
}

// Chatwoot stores the Instagram username on the contact under two keys
// (Instagram::WebhooksBaseService#instagram_attributes). Read either.
export function instagramUsername(c: ChatwootContact | undefined): string | undefined {
  const a = c?.additional_attributes;
  const u = a?.social_instagram_user_name || a?.social_profiles?.instagram;
  return typeof u === "string" && u ? u : undefined;
}

// The allowlist value is a Chatwoot contact id or an Instagram username
// (with or without a leading @, any case).
export function contactMatches(c: ChatwootContact | undefined, allowed: string): boolean {
  const want = allowed.trim().replace(/^@/, "").toLowerCase();
  if (!want || !c) return false;
  if (c.id !== undefined && String(c.id) === want) return true;
  const u = instagramUsername(c);
  return !!u && u.toLowerCase() === want;
}

export function describeContact(c: ChatwootContact | undefined, evt: ChatwootEvent): string {
  const u = instagramUsername(c);
  const igsid = evt.conversation?.contact_inbox?.source_id;
  return `contact ${c?.id ?? "?"}${u ? ` @${u}` : ""}${c?.name ? ` "${c.name}"` : ""}${igsid ? ` igsid ${igsid}` : ""}`;
}

// ---- webhook authentication --------------------------------------------------
// Chatwoot signs webhooks only when the webhook has a secret configured:
//   X-Chatwoot-Timestamp: <unix seconds>
//   X-Chatwoot-Signature: sha256=HMAC_SHA256(secret, "<timestamp>.<raw body>")
// (lib/webhooks/trigger.rb). Without a secret nothing identifies the caller, so
// the Worker also requires an unguessable path segment; see worker.ts.
export async function verifyChatwootSignature(
  rawBody: BufferSource,
  tsHeader: string | null,
  sigHeader: string | null,
  secret: string,
  nowMs: number = Date.now(),
  toleranceS = 300,
): Promise<boolean> {
  if (!tsHeader || !sigHeader || !/^\d{1,12}$/.test(tsHeader)) return false;
  if (Math.abs(nowMs / 1000 - Number(tsHeader)) > toleranceS) return false;
  const body = rawBody instanceof ArrayBuffer ? new Uint8Array(rawBody) : new Uint8Array(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
  const prefix = new TextEncoder().encode(`${tsHeader}.`);
  const data = new Uint8Array(prefix.length + body.length);
  data.set(prefix, 0);
  data.set(body, prefix.length);
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = hex(new Uint8Array(await crypto.subtle.sign("HMAC", key, data)));
  return safeEqual(sigHeader.trim().toLowerCase(), `sha256=${mac}`);
}

// Constant-time string compare (length is allowed to leak).
export function safeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// ---- replying through Chatwoot -----------------------------------------------

// The reply runs in waitUntil, which Cloudflare ends 30 seconds after the webhook
// was acknowledged. A send that hangs must fail (and be logged) well inside that,
// not be cut off silently.
export const SEND_TIMEOUT_MS = 12_000;

function messagesUrl(env: ChatwootEnv, conversationId: number): string {
  return `${env.CHATWOOT_BASE_URL.replace(/\/$/, "")}/api/v1/accounts/${env.CHATWOOT_ACCOUNT_ID}/conversations/${conversationId}/messages`;
}

// Multipart body for POST .../messages. `attachments[]` is the field name Rails
// needs for an array; Chatwoot types the file from its content-type, so
// audio/wav becomes file_type "audio" and is relayed to Instagram as one.
export function audioForm(wav: ArrayBuffer, filename = "reply.wav"): FormData {
  const fd = new FormData();
  fd.append("message_type", "outgoing");
  fd.append("private", "false");
  fd.append("is_voice_message", "true");
  fd.append("attachments[]", new Blob([wav], { type: "audio/wav" }), filename);
  return fd;
}

export async function sendChatwootAudio(env: ChatwootEnv, conversationId: number, wav: ArrayBuffer, timeoutMs: number = SEND_TIMEOUT_MS): Promise<void> {
  const res = await fetch(messagesUrl(env, conversationId), {
    method: "POST",
    headers: { api_access_token: env.CHATWOOT_API_TOKEN! },
    body: audioForm(wav),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const bodyText = await res.text();
  if (!res.ok) throw new Error(`chatwoot send ${res.status}: ${bodyText.slice(0, 300)}`);
}

// A private note is visible in Chatwoot only, never relayed to Instagram. Used to
// leave the spoken text next to the voice note so the thread reads back.
export async function sendChatwootNote(env: ChatwootEnv, conversationId: number, content: string, timeoutMs: number = SEND_TIMEOUT_MS): Promise<void> {
  const res = await fetch(messagesUrl(env, conversationId), {
    method: "POST",
    headers: { api_access_token: env.CHATWOOT_API_TOKEN!, "content-type": "application/json" },
    body: JSON.stringify({ content, message_type: "outgoing", private: true }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`chatwoot note ${res.status}: ${(await res.text()).slice(0, 300)}`);
}

// Cheapest authenticated call that also proves the account id is right.
export async function chatwootTokenCheck(env: ChatwootEnv): Promise<{ valid: boolean; note?: string }> {
  try {
    const res = await fetch(`${env.CHATWOOT_BASE_URL.replace(/\/$/, "")}/api/v1/accounts/${env.CHATWOOT_ACCOUNT_ID}/inboxes`, {
      headers: { api_access_token: env.CHATWOOT_API_TOKEN! },
      signal: AbortSignal.timeout(8000), // /health must answer even when Chatwoot hangs
    });
    if (res.ok) return { valid: true };
    const body = await res.text(); // whole, so publicNote can parse it; only the log is clipped
    console.warn(`token check: chatwoot ${res.status}: ${body.slice(0, 300)}`);
    return { valid: false, note: publicNote(res.status, body) };
  } catch (e) {
    console.warn("token check: chatwoot:", (e as Error).message);
    return { valid: false, note: publicFailure(e) };
  }
}

// ---- attachments ---------------------------------------------------------------

// What to tell the model an attachment was, when it cannot see it.
const ATTACHMENT_WORDS: Record<string, string> = {
  image: "a photo", audio: "a voice message", video: "a video", file: "a file",
  ig_reel: "a reel", ig_post: "a post", share: "a post", ig_story: "a story", story_mention: "a story mention",
  location: "a location", contact: "a contact",
};

// A DM is at most 1000 characters on Instagram. Anything longer is not a normal
// message; clip it so one delivery cannot bloat the prompt or the stored history.
export const MAX_INCOMING_CHARS = 2000;
const MAX_ATTACHMENT_NOTES = 10;
export function clipIncoming(text: string): string {
  return text.length > MAX_INCOMING_CHARS ? `${text.slice(0, MAX_INCOMING_CHARS)}…` : text;
}

// The text half of an incoming message: what he typed, plus a note for each
// attachment. Photos are also sent to the model as images (imagesOf); the note is
// what stays in the stored history, so memory never carries image data.
export function describeIncoming(evt: Pick<ChatwootEvent, "content" | "attachments">): string {
  const typed = clipIncoming(evt.content?.trim() ?? "");
  const notes = (evt.attachments ?? []).slice(0, MAX_ATTACHMENT_NOTES).map((a) => `[sent ${ATTACHMENT_WORDS[a.file_type ?? ""] ?? "an attachment"}]`);
  const text = [...notes, typed].filter(Boolean).join(" ");
  return text || "[sent a message]";
}

// The Meta route's attachments in the shape the helpers here take, so both routes
// describe (and see) what was sent the same way. Meta names a reel `reel` or
// `ig_reel` depending on the API version; the other types already match.
export interface MetaAttachment { type?: string; payload?: { url?: string } | null }
export function fromMetaAttachments(list: MetaAttachment[] | undefined): ChatwootAttachment[] {
  if (!Array.isArray(list)) return [];
  return list.map((a) => ({ file_type: a?.type === "reel" ? "ig_reel" : a?.type, data_url: a?.payload?.url }));
}

export const IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"] as const;
export type ImageType = (typeof IMAGE_TYPES)[number];
// Claude accepts up to 5 MB of base64 per image; base64 is 4/3 of the raw size.
export const MAX_IMAGE_BYTES = Math.floor((5 * 1024 * 1024 * 3) / 4);
const MAX_IMAGES = 3;

export function imagesOf(evt: Pick<ChatwootEvent, "attachments">): ChatwootAttachment[] {
  return (evt.attachments ?? []).filter((a) => a.file_type === "image" && !!a.data_url).slice(0, MAX_IMAGES);
}

// Identify an image by its magic bytes.
export function sniffImageType(b: Uint8Array): ImageType | undefined {
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return "image/gif";
  if (b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
      && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "image/webp";
  return undefined;
}

function hexStart(bytes: Uint8Array): string {
  return [...bytes.slice(0, 12)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

// Reads a response body, giving up as soon as it exceeds `max` bytes, so an
// oversized (or endless) download is never buffered whole. Undefined when over.
export async function readCapped(res: { headers: Headers; body: ReadableStream<Uint8Array> | null }, max: number): Promise<Uint8Array | undefined> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) { await res.body?.cancel().catch(() => {}); return undefined; }
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) { await reader.cancel().catch(() => {}); return undefined; }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

// Only fetch what looks like a public CDN link: https, no credentials in the URL.
export function isFetchableImageUrl(raw: string | undefined): boolean {
  if (!raw) return false;
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  return u.protocol === "https:" && !u.username && !u.password;
}

const IMAGE_FETCH_TIMEOUT_MS = 8000;
const MAX_IMAGE_REDIRECTS = 3;

// GET that follows redirects by hand, so every hop is held to the same rule as
// the first URL (isFetchableImageUrl). With `redirect: "follow"` only the first
// URL is checked and a redirect can lead anywhere. Undefined when a hop fails the
// rule or there are too many.
async function fetchFollowingHttps(start: string, signal: AbortSignal): Promise<Response | undefined> {
  let url = start;
  for (let hop = 0; hop <= MAX_IMAGE_REDIRECTS; hop++) {
    // Meta's CDN answers a request without a User-Agent with a redirect to an HTML
    // page, and Workers' fetch sends none by default.
    const res = await fetch(url, {
      redirect: "manual",
      headers: { "user-agent": "Mozilla/5.0 (compatible; ig-voice-reply/1.0; +https://ig-reply.aswincloud.com)" },
      signal,
    });
    const location = res.status >= 300 && res.status < 400 ? res.headers.get("location") : null;
    if (!location) return res;
    await res.body?.cancel().catch(() => {});
    let next: string;
    try { next = new URL(location, url).href; } catch { return undefined; }
    if (!isFetchableImageUrl(next)) return undefined;
    url = next;
  }
  return undefined;
}

// Downloads one photo for the model. Returns undefined (and the reply falls back to
// the text note) on any failure: expired CDN link, unsupported type, too large.
export async function fetchImage(a: ChatwootAttachment): Promise<{ media_type: ImageType; data: string } | undefined> {
  try {
    if (!isFetchableImageUrl(a.data_url)) { console.warn("image skipped: not an https url"); return undefined; }
    const res = await fetchFollowingHttps(a.data_url!, AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS));
    if (!res) { console.warn("image skipped: redirected somewhere that is not https, or too many times"); return undefined; }
    if (!res.ok) { console.warn(`image fetch ${res.status}`); await res.body?.cancel().catch(() => {}); return undefined; }
    const bytes = await readCapped(res, MAX_IMAGE_BYTES);
    if (!bytes) { console.warn(`image too large: over ${MAX_IMAGE_BYTES} bytes`); return undefined; }
    // Trust the bytes, not the header: a CDN can serve WebP (or an error page)
    // under a JPEG content-type, and Claude rejects a mismatched media type with
    // "Could not process image".
    const media_type = sniffImageType(bytes);
    if (!media_type) {
      console.warn(`not a supported image: header ${res.headers.get("content-type")}, ${bytes.byteLength} bytes, starts ${hexStart(bytes)}`);
      return undefined;
    }
    return { media_type, data: Buffer.from(bytes).toString("base64") };
  } catch (e) {
    console.warn("image fetch failed:", (e as Error).message);
    return undefined;
  }
}
