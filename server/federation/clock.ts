/**
 * Clock difference between this server and a peer site.
 *
 * Sites have no internet, so their clocks drift apart by minutes. A message carries the clock of the
 * site that wrote it; shown as is, the other site's replies sort before or after ours in the wrong
 * order. Every heartbeat gives a sample (the peer's `serverTime` against the middle of the request),
 * and a sample from a fast round trip is the most exact, so the offset comes from the best of the
 * last few. Messages from that site are then moved onto this server's clock.
 */

const SAMPLES_KEPT = 8;

export class ClockOffsetTracker {
  private samples: { offsetMs: number; rttMs: number }[] = [];

  /** `sentAt`/`receivedAt`: this server's clock around the request; `peerTime`: the peer's clock in its answer. */
  add(sentAt: number, receivedAt: number, peerTime: number): void {
    const rttMs = receivedAt - sentAt;
    if (!Number.isFinite(rttMs) || rttMs < 0 || !Number.isFinite(peerTime)) return;
    this.samples.push({ offsetMs: peerTime - (sentAt + receivedAt) / 2, rttMs });
    if (this.samples.length > SAMPLES_KEPT) this.samples.shift();
  }

  /** Peer clock minus this clock, in ms (positive = the peer is ahead); null before the first sample. */
  get offsetMs(): number | null {
    if (this.samples.length === 0) return null;
    return Math.round(this.samples.reduce((best, sample) => (sample.rttMs < best.rttMs ? sample : best)).offsetMs);
  }
}

/**
 * A time written on a peer, on this server's clock. Never later than `now`: a clock that is only
 * a little off must not put a message in the future.
 */
export function toLocalTime(peerTimeMs: number, offsetMs: number | null, now: number = Date.now()): Date {
  return new Date(Math.min(peerTimeMs - (offsetMs ?? 0), now));
}
