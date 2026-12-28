// One clock for everything a webhook delivery sets off.
//
// The reply is made in waitUntil, which Cloudflare ends 30 seconds after the
// webhook was acknowledged. Each step has its own timeout (photos 8 s, the model
// 18 s, speech 15 s, the send 12 s), and each is sensible alone, but together
// they come to far more than 30 s. A slow model followed by a slow voice would
// run into the wall mid-send: no voice note, and no log line saying why, because
// the runtime just stops. So every step is given the smaller of its own cap and
// what is left of the window, minus what the steps after it still need.

// Where the work must be finished. Under the runtime's 30 s, to leave room for
// the KV writes between the steps and for the failure to be logged.
export const WORK_WINDOW_MS = 28_000;
// What speaking a line and sending it need at the least; the model may not eat into it.
export const SPEAK_AND_SEND_RESERVE_MS = 10_000;
// What the send alone needs; speech may not eat into it.
export const SEND_RESERVE_MS = 4_000;
// Below this a call cannot succeed anyway.
export const MIN_STAGE_MS = 1_500;
// The profile refresh is a second model call; not worth starting with less than this left.
export const PROFILE_MIN_MS = 6_000;

export interface Clock { left(): number }

export function startClock(windowMs: number = WORK_WINDOW_MS, now: () => number = () => Date.now()): Clock {
  const end = now() + windowMs;
  return { left: () => Math.max(0, end - now()) };
}

// The timeout for one step: its own cap, or what is left after setting `reserve`
// aside for the steps that follow, whichever is smaller; never under `floor`, so
// a step that must be tried (a send, once the speech is paid for) still gets a
// real attempt and a logged failure instead of an instant abort.
export function capped(clock: Clock, capMs: number, reserveMs = 0, floorMs = 0): number {
  return Math.max(floorMs, Math.min(capMs, clock.left() - reserveMs));
}

// When a message was written, in ms, from what either route reports: Meta sends
// milliseconds, Chatwoot seconds or an ISO string depending on the version.
// Undefined when absent or unreadable.
export function sentAtMs(raw: unknown): number | undefined {
  if (typeof raw === "string" && raw.trim() !== "") {
    const asNumber = Number(raw);
    const t = Number.isFinite(asNumber) ? asNumber : Date.parse(raw);
    return Number.isFinite(t) && t > 0 ? (t < 1e11 ? t * 1000 : t) : undefined;
  }
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return undefined;
  return raw < 1e11 ? raw * 1000 : raw; // below 1e11 it can only be seconds (ms would be 1973)
}
