// Server-side HLC stamps (SPEC-05). The process never absorbs device stamps into a shared clock
// (one tenant's forged future stamp must not move another tenant's clock). Instead:
//   serverNow()       the server's physical-time HLC, sent to devices with every response
//   stampAbove(row)   a stamp that orders after every clock stored on that one row (server writes
//                     that must win, e.g. a web edit), seeded from the row itself
//   providerStamp()   a stamp just below the lead's capture time, so any value a person typed after
//                     the capture beats a provider or extraction fill
import { HlcSource, encodeHlc, MAX_FUTURE_SKEW_MS, decodeHlc, isHlc } from "@leadfair/sync-core";

const physical = new HlcSource("server");

export const serverNow = () => physical.now();

export function stampAbove(clocks: Record<string, string>, nowMs = Date.now()): string {
  const h = new HlcSource("server", { now: () => nowMs });
  for (const c of Object.values(clocks)) {
    // clocks on the row were checked on the way in; clamp anyway so a bad row cannot push the stamp far ahead
    if (isHlc(c) && decodeHlc(c).wall <= nowMs + MAX_FUTURE_SKEW_MS) h.receive(c);
  }
  return h.now();
}

export function providerStamp(capturedAtIso: string, seq = 0): string {
  const wall = Math.max(0, Date.parse(capturedAtIso) - 1);
  return encodeHlc({ wall, counter: seq, node: "server" });
}

/**
 * A stamp that orders just after one stored field clock and before any later write to that field
 * (the authoritative extraction re-run replacing an unchanged AI value).
 */
export function justAbove(clock: string): string {
  const c = decodeHlc(clock);
  return c.counter < 999_999
    ? encodeHlc({ wall: c.wall, counter: c.counter + 1, node: "server" })
    : encodeHlc({ wall: c.wall + 1, counter: 0, node: "server" });
}
