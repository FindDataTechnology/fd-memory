// Distill provider circuit breaker (bounded-memory-storage-growth, 2026-12-04).
//
// During the incident a upstream provider (deepseek-v4.1-flash) answered 400/500
// to every call while the scheduler retried on its normal backoff. Each retry
// is cheap at the sidecar but the failed runs kept the lane churning. After N
// consecutive provider failures the breaker opens: `drain()` stops starting new
// distill runs (cursors are preserved by the existing failure path), and the
// breaker half-opens after a capped cooldown. `/healthz` reports the failure
// count so "provider failing" is distinguishable from "nothing to distill".

export interface CircuitConfig {
  threshold: number;
  openMs: number;
}

export function circuitConfig(env: NodeJS.ProcessEnv = process.env): CircuitConfig {
  const t = Number(env.FD_MEMORY_PROVIDER_FAIL_THRESHOLD ?? 5);
  const m = Number(env.FD_MEMORY_PROVIDER_FAIL_COOLDOWN_MS ?? 300_000);
  return {
    threshold: Number.isFinite(t) && t > 0 ? Math.floor(t) : 5,
    openMs: Number.isFinite(m) && m > 0 ? Math.floor(m) : 300_000,
  };
}

export interface CircuitSnapshot {
  consecutive: number;
  open: boolean;
  open_until: number;
  fail_count: number;
  last_error: string;
}

export class ProviderCircuit {
  private consecutive = 0;
  private openUntil = 0;
  private total = 0;
  private lastError = "";

  constructor(private readonly cfg: CircuitConfig = circuitConfig()) {}

  recordFailure(now = Date.now(), err?: string): void {
    this.consecutive += 1;
    this.total += 1;
    if (err) this.lastError = String(err).slice(0, 300);
    if (this.consecutive >= this.cfg.threshold) this.openUntil = now + this.cfg.openMs;
  }

  recordSuccess(): void {
    this.consecutive = 0;
    this.openUntil = 0;
  }

  isOpen(now = Date.now()): boolean {
    return now < this.openUntil;
  }

  // True once the cooldown has elapsed but the breaker has not yet been reset
  // by a success: the next call is the SINGLE half-open probe. Callers must let
  // exactly one probe through and skip further work until it resolves.
  isHalfOpen(now = Date.now()): boolean {
    return this.consecutive >= this.cfg.threshold && now >= this.openUntil;
  }

  snapshot(now = Date.now()): CircuitSnapshot {
    return {
      consecutive: this.consecutive,
      open: this.isOpen(now),
      open_until: this.openUntil,
      fail_count: this.total,
      last_error: this.lastError,
    };
  }

  reset(): void {
    this.consecutive = 0;
    this.openUntil = 0;
    this.total = 0;
    this.lastError = "";
  }
}
