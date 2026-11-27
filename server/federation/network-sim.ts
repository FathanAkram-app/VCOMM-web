import fs from 'fs';
import type { NextFunction, Request, Response } from 'express';

/**
 * DEVELOPMENT ONLY: makes this site's federation link behave like a poor satellite connection, so
 * the pending/connecting/disconnected states and the outbox can be tried on one machine.
 *
 * Off unless FEDERATION_NETWORK_SIM_FILE is set (scripts/run-sites.mjs sets it). The file holds
 * {"mode": "..."} and is re-read while running, so the mode changes without a restart.
 * It affects only traffic between sites (both directions); local users still reach this server.
 */
export type SimMode = 'off' | 'slow' | 'flaky' | 'down' | 'flap';

const FLAP_UP_MS = 25_000;
const FLAP_DOWN_MS = 20_000;
const RELOAD_MS = 500;

interface Profile {
  /** Added delay range for a request that goes through */
  delayMs: [number, number];
  /** Chance a request is lost (it then hangs for dropAfterMs and fails) */
  loss: number;
}

const PROFILES: Record<'slow' | 'flaky', Profile> = {
  slow: { delayMs: [1_500, 4_000], loss: 0.05 },
  flaky: { delayMs: [200, 2_500], loss: 0.35 },
};

const MODES: SimMode[] = ['off', 'slow', 'flaky', 'down', 'flap'];

class NetworkSim {
  private readonly file = process.env.FEDERATION_NETWORK_SIM_FILE;
  private mode: SimMode = 'off';
  private loadedAt = 0;
  private flapStartedAt = Date.now();

  get enabled(): boolean {
    return Boolean(this.file);
  }

  private current(): SimMode {
    if (!this.file) return 'off';
    const now = Date.now();
    if (now - this.loadedAt >= RELOAD_MS) {
      this.loadedAt = now;
      let next: SimMode = 'off';
      try {
        const value = JSON.parse(fs.readFileSync(this.file, 'utf-8')).mode;
        if (MODES.includes(value)) next = value;
      } catch {
        // No file yet, or half-written: treat as off
      }
      if (next !== this.mode) {
        console.log(`[NetworkSim] mode ${this.mode} -> ${next}`);
        if (next === 'flap') this.flapStartedAt = now;
        this.mode = next;
      }
    }
    return this.mode;
  }

  /** Whether a flapping link is in its outage phase right now. */
  private flapIsDown(): boolean {
    return (Date.now() - this.flapStartedAt) % (FLAP_UP_MS + FLAP_DOWN_MS) >= FLAP_UP_MS;
  }

  /** Waits like a bad link would. Resolves 'lost' when the request should fail. */
  async pass(): Promise<'ok' | 'lost'> {
    const mode = this.current();
    if (mode === 'off') return 'ok';
    if (mode === 'down' || (mode === 'flap' && this.flapIsDown())) {
      await sleep(randomBetween(1_000, 3_000));
      return 'lost';
    }
    if (mode === 'flap') return 'ok';
    const profile = PROFILES[mode];
    if (Math.random() < profile.loss) {
      await sleep(randomBetween(1_000, 3_000));
      return 'lost';
    }
    await sleep(randomBetween(...profile.delayMs));
    return 'ok';
  }

  /** Express middleware for requests coming in from other sites. */
  middleware() {
    return async (req: Request, res: Response, next: NextFunction) => {
      if (!this.enabled || this.current() === 'off') return next();
      if ((await this.pass()) === 'lost') {
        req.socket.destroy();
        return;
      }
      if (!res.writableEnded) next();
    };
  }
}

function randomBetween(min: number, max: number): number {
  return Math.round(min + Math.random() * (max - min));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const networkSim = new NetworkSim();
