const MAX_KEYS = 10_000;

export class Limiter {
  #max: number;
  #windowMs: number;
  // Every window has the same length, so insertion order is also the order in which they end.
  #windows = new Map<string, { hits: number; ends: number }>();

  constructor(max: number, windowMs: number) {
    this.#max = max;
    this.#windowMs = windowMs;
  }

  hit(key: string): boolean {
    this.#forgetEnded();
    const window = this.#windows.get(key);
    if (window) return ++window.hits <= this.#max;
    this.#windows.set(key, { hits: 1, ends: Date.now() + this.#windowMs });
    return this.#max > 0;
  }

  // Seconds until the next hit is allowed, 0 when it is allowed now.
  retryAfter(key: string): number {
    this.#forgetEnded();
    const window = this.#windows.get(key);
    return window && window.hits >= this.#max ? Math.ceil((window.ends - Date.now()) / 1000) : 0;
  }

  #forgetEnded() {
    for (const [key, { ends }] of this.#windows) {
      if (ends > Date.now() && this.#windows.size < MAX_KEYS) return;
      this.#windows.delete(key);
    }
  }
}
