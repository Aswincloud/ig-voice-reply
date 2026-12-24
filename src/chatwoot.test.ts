import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { verifyChatwootSignature, safeEqual, isIncomingMessage, contactOf, contactMatches, instagramUsername, audioForm, describeIncoming, imagesOf, sniffImageType, readCapped, isFetchableImageUrl, clipIncoming, fromMetaAttachments, MAX_INCOMING_CHARS, type ChatwootEvent } from "./chatwoot.ts";

const secret = "whsec_test";
const body = JSON.stringify({ event: "message_created", id: 1, content: "hi" });
const raw = new TextEncoder().encode(body);
const nowMs = 1_760_000_000_000;
const ts = String(Math.floor(nowMs / 1000));
const sign = (t: string, b: string, s = secret) => `sha256=${createHmac("sha256", s).update(`${t}.${b}`).digest("hex")}`;

test("accepts a signature Chatwoot would produce", async () => {
  assert.equal(await verifyChatwootSignature(raw, ts, sign(ts, body), secret, nowMs), true);
});
test("accepts an upper-case hex digest", async () => {
  assert.equal(await verifyChatwootSignature(raw, ts, sign(ts, body).toUpperCase(), secret, nowMs), true);
});
test("rejects a tampered body", async () => {
  const other = new TextEncoder().encode(body.replace("hi", "ho"));
  assert.equal(await verifyChatwootSignature(other, ts, sign(ts, body), secret, nowMs), false);
});
test("rejects a signature over a different timestamp than the header", async () => {
  assert.equal(await verifyChatwootSignature(raw, ts, sign(String(Number(ts) - 1), body), secret, nowMs), false);
});
test("rejects a stale timestamp (replay)", async () => {
  const old = String(Number(ts) - 3600);
  assert.equal(await verifyChatwootSignature(raw, old, sign(old, body), secret, nowMs), false);
});
test("rejects a missing header, a bad timestamp, and the wrong secret", async () => {
  assert.equal(await verifyChatwootSignature(raw, ts, null, secret, nowMs), false);
  assert.equal(await verifyChatwootSignature(raw, null, sign(ts, body), secret, nowMs), false);
  assert.equal(await verifyChatwootSignature(raw, "yesterday", sign("yesterday", body), secret, nowMs), false);
  assert.equal(await verifyChatwootSignature(raw, ts, sign(ts, body, "other"), secret, nowMs), false);
});

test("safeEqual", () => {
  assert.equal(safeEqual("abc", "abc"), true);
  assert.equal(safeEqual("abc", "abd"), false);
  assert.equal(safeEqual("abc", "abcd"), false);
  assert.equal(safeEqual("", ""), true);
});

const contact = { id: 42, name: "Raagul", additional_attributes: { social_profiles: { instagram: "RaagulRockzz" }, social_instagram_user_name: "RaagulRockzz" } };
const incoming: ChatwootEvent = { event: "message_created", id: 7, content: "hey", message_type: "incoming", private: false, sender: contact, conversation: { id: 3, inbox_id: 1, contact_inbox: { source_id: "1234567890" } } };

test("only real incoming messages are handled", () => {
  assert.equal(isIncomingMessage(incoming), true);
  assert.equal(isIncomingMessage({ ...incoming, message_type: 0 }), true);
  assert.equal(isIncomingMessage({ ...incoming, message_type: "outgoing" }), false);
  assert.equal(isIncomingMessage({ ...incoming, private: true }), false);
  assert.equal(isIncomingMessage({ ...incoming, event: "message_updated" }), false);
  assert.equal(isIncomingMessage({ ...incoming, event: "conversation_created" }), false);
});

test("contact comes from sender, else from the conversation", () => {
  assert.equal(contactOf(incoming)?.id, 42);
  assert.equal(contactOf({ ...incoming, sender: undefined, conversation: { id: 3, meta: { sender: { id: 9 } } } })?.id, 9);
});

test("username is read from either key Chatwoot writes", () => {
  assert.equal(instagramUsername(contact), "RaagulRockzz");
  assert.equal(instagramUsername({ id: 1, additional_attributes: { social_profiles: { instagram: "x" } } }), "x");
  assert.equal(instagramUsername({ id: 1, additional_attributes: { social_instagram_user_name: "y" } }), "y");
  assert.equal(instagramUsername({ id: 1 }), undefined);
});

test("allowlist matches by id or username, case-insensitively, with or without @", () => {
  assert.equal(contactMatches(contact, "42"), true);
  assert.equal(contactMatches(contact, "raagulrockzz"), true);
  assert.equal(contactMatches(contact, "@RaagulRockzz"), true);
  assert.equal(contactMatches(contact, "43"), false);
  assert.equal(contactMatches(contact, "someoneelse"), false);
  assert.equal(contactMatches(contact, ""), false);
  assert.equal(contactMatches(undefined, "42"), false);
  assert.equal(contactMatches({ id: 42 }, "raagulrockzz"), false); // no username on record: id only
});

test("the multipart body names the file field the way Rails expects", () => {
  const fd = audioForm(new Uint8Array([82, 73, 70, 70]).buffer);
  assert.equal(fd.get("message_type"), "outgoing");
  assert.equal(fd.get("private"), "false");
  assert.equal(fd.get("is_voice_message"), "true");
  const file = fd.get("attachments[]");
  assert.ok(file instanceof Blob);
  assert.equal(file.type, "audio/wav");
  assert.equal((file as File).name, "reply.wav");
  assert.equal(file.size, 4);
});

test("incoming text describes attachments and keeps what he typed", () => {
  assert.equal(describeIncoming({ content: "hey" }), "hey");
  assert.equal(describeIncoming({ content: "", attachments: [{ file_type: "image" }] }), "[sent a photo]");
  assert.equal(describeIncoming({ content: "idhu paru", attachments: [{ file_type: "image" }] }), "[sent a photo] idhu paru");
  assert.equal(describeIncoming({ content: null, attachments: [{ file_type: "ig_reel" }] }), "[sent a reel]");
  assert.equal(describeIncoming({ content: "", attachments: [{ file_type: "audio" }] }), "[sent a voice message]");
  assert.equal(describeIncoming({ content: "", attachments: [{ file_type: "mystery" }] }), "[sent an attachment]");
  assert.equal(describeIncoming({}), "[sent a message]");
});

test("only photos with a URL are passed to the model, at most three", () => {
  const img = { file_type: "image", data_url: "https://x/y.jpg" };
  assert.equal(imagesOf({ attachments: [img, { file_type: "audio", data_url: "https://x/a" }, { file_type: "image" }] }).length, 1);
  assert.equal(imagesOf({ attachments: [img, img, img, img] }).length, 3);
  assert.equal(imagesOf({}).length, 0);
});

test("image type comes from the bytes, not the header", () => {
  assert.equal(sniffImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
  assert.equal(sniffImageType(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), "image/png");
  assert.equal(sniffImageType(new TextEncoder().encode("GIF89a")), "image/gif");
  assert.equal(sniffImageType(new TextEncoder().encode("RIFF\x00\x00\x00\x00WEBPVP8 ")), "image/webp");
  assert.equal(sniffImageType(new TextEncoder().encode("<!DOCTYPE html>")), undefined);
  assert.equal(sniffImageType(new Uint8Array([])), undefined);
});

test("readCapped returns the body when it fits and gives up once it does not", async () => {
  const body = new Uint8Array(1000).fill(7);
  assert.deepEqual(await readCapped(new Response(body), 1000), body);
  assert.equal(await readCapped(new Response(body), 999), undefined);
  // A declared length over the cap is refused without reading.
  assert.equal(await readCapped({ headers: new Headers({ "content-length": "5000" }), body: null }, 1000), undefined);
  // No declared length: counted while streaming, across chunks.
  const chunked = () => new ReadableStream<Uint8Array>({ start(c) { for (let i = 0; i < 4; i++) c.enqueue(new Uint8Array(300)); c.close(); } });
  assert.equal((await readCapped({ headers: new Headers(), body: chunked() }, 1200))?.byteLength, 1200);
  assert.equal(await readCapped({ headers: new Headers(), body: chunked() }, 1199), undefined);
  assert.equal((await readCapped({ headers: new Headers(), body: null }, 10))?.byteLength, 0);
});

test("only https links without credentials are fetched as photos", () => {
  assert.equal(isFetchableImageUrl("https://scontent.cdninstagram.com/v/t1/photo.jpg?sig=abc"), true);
  for (const bad of [undefined, "", "not a url", "http://scontent.cdninstagram.com/p.jpg", "file:///etc/passwd", "data:image/png;base64,AAAA", "https://user:pw@cdn.example/p.jpg"]) {
    assert.equal(isFetchableImageUrl(bad), false, String(bad));
  }
});

test("an over-long message is clipped, a normal one is untouched", () => {
  assert.equal(clipIncoming("hi da"), "hi da");
  const long = "அ".repeat(MAX_INCOMING_CHARS + 500);
  assert.equal(clipIncoming(long).length, MAX_INCOMING_CHARS + 1);
  assert.ok(describeIncoming({ content: long }).length <= MAX_INCOMING_CHARS + 1);
  const many = Array.from({ length: 200 }, () => ({ file_type: "image" }));
  assert.equal(describeIncoming({ attachments: many }).split("[sent a photo]").length - 1, 10);
});

test("Meta attachments are described the same way as Chatwoot's", () => {
  const list = fromMetaAttachments([{ type: "image", payload: { url: "https://cdn.example/p.jpg" } }, { type: "reel" }, { type: "story_mention", payload: null }, {}]);
  assert.deepEqual(list.map((a) => a.file_type), ["image", "ig_reel", "story_mention", undefined]);
  assert.equal(describeIncoming({ content: "paaru", attachments: list }), "[sent a photo] [sent a reel] [sent a story mention] [sent an attachment] paaru");
  assert.equal(imagesOf({ attachments: list }).length, 1);
  assert.deepEqual(fromMetaAttachments(undefined), []);
  assert.deepEqual(fromMetaAttachments("nope" as never), []);
});
