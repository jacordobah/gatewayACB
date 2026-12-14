function poolError(code) {
  return Object.assign(new Error(code), { code, status: 503 });
}

class AsyncTaskPool {
  constructor({ concurrency, maxQueue, queueTimeoutMs }) {
    if (!Number.isInteger(concurrency) || concurrency < 1 ||
        !Number.isInteger(maxQueue) || maxQueue < 0 ||
        !Number.isInteger(queueTimeoutMs) || queueTimeoutMs < 1) {
      throw new Error("Invalid pool configuration");
    }
    Object.assign(this, { concurrency, maxQueue, queueTimeoutMs });
    this.active = 0;
    this.queue = [];
    this.closed = false;
    this.counts = { completed: 0, rejected: 0, expired: 0, cancelled: 0 };
  }

  run(task, { signal } = {}) {
    if (signal?.aborted) return Promise.reject(signal.reason);
    if (this.closed || (this.active >= this.concurrency && this.queue.length >= this.maxQueue)) {
      this.counts.rejected++;
      return Promise.reject(poolError("GW_POOL_SATURATED"));
    }
    return new Promise((resolve, reject) => {
      const entry = { task, signal, resolve, reject };
      entry.cleanup = () => {
        clearTimeout(entry.timer);
        signal?.removeEventListener("abort", entry.abort);
      };
      const remove = (error, counter) => {
        const index = this.queue.indexOf(entry);
        if (index < 0) return;
        this.queue.splice(index, 1);
        entry.cleanup();
        this.counts[counter]++;
        reject(error);
      };
      entry.abort = () => remove(signal.reason, "cancelled");
      if (this.active < this.concurrency) {
        this.start(entry);
      } else {
        entry.expiresAt = performance.now() + this.queueTimeoutMs;
        this.queue.push(entry);
        signal?.addEventListener("abort", entry.abort, { once: true });
        entry.timer = setTimeout(() => remove(poolError("GW_POOL_QUEUE_TIMEOUT"), "expired"), this.queueTimeoutMs);
        if (signal?.aborted) entry.abort();
      }
    });
  }

  start(entry) {
    entry.cleanup();
    if (entry.signal?.aborted) {
      this.counts.cancelled++;
      entry.reject(entry.signal.reason);
      return;
    }
    if (entry.expiresAt !== undefined && performance.now() >= entry.expiresAt) {
      this.counts.expired++;
      entry.reject(poolError("GW_POOL_QUEUE_TIMEOUT"));
      return;
    }
    this.active++;
    Promise.resolve().then(async () => {
      try {
        entry.signal?.throwIfAborted();
        return await entry.task();
      } finally {
        this.active--;
        this.counts.completed++;
        this.drain();
      }
    }).then(entry.resolve, entry.reject);
  }

  drain() {
    while (!this.closed && this.active < this.concurrency && this.queue.length) this.start(this.queue.shift());
  }

  close() {
    this.closed = true;
    for (const entry of this.queue.splice(0)) {
      entry.cleanup();
      this.counts.rejected++;
      entry.reject(poolError("GW_POOL_SATURATED"));
    }
  }

  snapshot() {
    return { active: this.active, queued: this.queue.length, ...this.counts };
  }
}

module.exports = { AsyncTaskPool };
