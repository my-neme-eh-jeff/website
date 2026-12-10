/**
 * How a tool reaches UI that Qwik owns, so an agent's action shows on screen
 * the way a person's would.
 *
 * A component marks its root `data-agent-surface="<name>"` and answers
 * `useOnDocument(SURFACE_EVENT, $(...))` for its own name: ack() at once,
 * reply() when done. One event for every surface, so `verify`'s WAKES needs
 * one entry, and it fires only when an agent calls a tool. verify checks that
 * every surface a tool calls is marked on some built page.
 */
export const SURFACE_EVENT = "agent";

export type SurfaceReply =
  { ok: true; text: string } | { ok: false; error: string };

export type SurfaceCall = {
  surface: string;
  action: string;
  input: Record<string, string>;
  /** Called first, so a slow answer isn't taken for a missing listener. */
  ack: () => void;
  reply: (r: SurfaceReply) => void;
};

/** The first call resumes Qwik and fetches the handler's bundle. */
const ACK_MS = 10_000;

/** `null` when no such surface is on this page. */
export function callSurface(
  surface: string,
  action: string,
  input: Record<string, string>,
  workMs = 120_000,
): Promise<SurfaceReply | null> {
  if (!document.querySelector(`[data-agent-surface~="${surface}"]`))
    return Promise.resolve(null);
  return new Promise((resolve) => {
    let acked = false;
    const done = (r: SurfaceReply) => {
      clearTimeout(ackTimer);
      clearTimeout(workTimer);
      resolve(r);
    };
    const ackTimer = setTimeout(() => {
      if (!acked) done({ ok: false, error: `The ${surface} did not respond.` });
    }, ACK_MS);
    const workTimer = setTimeout(
      () => done({ ok: false, error: `The ${surface} took too long.` }),
      workMs,
    );
    document.dispatchEvent(
      new CustomEvent<SurfaceCall>(SURFACE_EVENT, {
        detail: {
          surface,
          action,
          input,
          ack: () => (acked = true),
          reply: done,
        },
      }),
    );
  });
}
