class CircuitBreaker {
  constructor(config, now = () => performance.now()) {
    for (const key of ["failureThreshold", "failureGapMs", "resetTimeoutMs", "successThreshold"]) {
      if (!Number.isSafeInteger(config[key]) || config[key] < 1) throw new Error(`Invalid circuit ${key}`);
    }
    Object.assign(this, config);
    this.now = now;
    this.state = "CLOSED";
    this.generation = 0;
    this.failures = 0;
    this.successes = 0;
    this.lastFailureAt = null;
    this.openUntil = 0;
    this.probeActive = false;
  }

  check() {
    if (this.state === "OPEN" && this.now() >= this.openUntil) this.transition("HALF_OPEN");
    if (this.state === "OPEN" || this.probeActive) {
      throw Object.assign(new Error("Circuito del servicio temporalmente abierto"), {
        code: "GW_CIRCUIT_OPEN",
        retryAfter: Math.max(1, Math.ceil((this.openUntil - this.now()) / 1000)),
      });
    }
  }

  acquire() {
    this.check();
    const generation = this.generation;
    if (this.state === "HALF_OPEN") this.probeActive = true;
    let completed = false;
    return {
      complete: (outcome) => {
        if (completed || generation !== this.generation) return;
        completed = true;
        this.probeActive = false;
        if (this.state === "HALF_OPEN") {
          if (outcome === "failure") this.transition("OPEN");
          else if (outcome === "success") {
            if (++this.successes >= this.successThreshold) this.transition("CLOSED");
          } else this.successes = 0;
        } else if (outcome === "success") {
          this.failures = 0;
          this.lastFailureAt = null;
        } else if (outcome === "failure") {
          const now = this.now();
          if (this.lastFailureAt === null || now - this.lastFailureAt > this.failureGapMs) this.failures = 0;
          this.lastFailureAt = now;
          if (++this.failures >= this.failureThreshold) this.transition("OPEN");
        }
      },
    };
  }

  transition(state) {
    this.state = state;
    this.generation++;
    this.failures = 0;
    this.successes = 0;
    this.lastFailureAt = null;
    this.probeActive = false;
    this.openUntil = state === "OPEN" ? this.now() + this.resetTimeoutMs : 0;
  }

  snapshot() {
    return { state: this.state, failures: this.failures, successes: this.successes, probeActive: this.probeActive };
  }
}

module.exports = { CircuitBreaker };
