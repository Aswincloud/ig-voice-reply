// What /health may say about a failed upstream check. /health is public and
// unauthenticated, so it must not relay whatever an upstream (or a network
// stack) put in its error: response bodies and exception messages can carry
// ids, trace tokens and internal host names. The full text goes to the log
// (`npm run tail`); the public note is built only from values with a known shape.

// For an HTTP error: the status, plus Meta's error type and codes when the body
// is a Graph API error. Those codes are what the troubleshooting table keys on
// (190 = token invalidated).
export function publicNote(status: number, body: string): string {
  let note = `HTTP ${status}`;
  try {
    const err = (JSON.parse(body) as { error?: unknown } | null)?.error;
    if (err && typeof err === "object") {
      const { type, code, error_subcode } = err as Record<string, unknown>;
      if (typeof type === "string" && /^[A-Za-z_]{1,40}$/.test(type)) note += ` ${type}`;
      if (Number.isInteger(code)) note += ` code ${code}`;
      if (Number.isInteger(error_subcode)) note += ` subcode ${error_subcode}`;
    }
  } catch { /* not JSON: the status is all there is to say */ }
  return note;
}

// For a call that never got an answer.
export function publicFailure(e: unknown): string {
  return (e as { name?: string } | null)?.name === "TimeoutError" ? "timed out" : "unreachable";
}
