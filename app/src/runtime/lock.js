// LockService.getDocumentLock() across worker threads (shared memory).
'use strict';

class SharedLock {
  constructor(sab) { this.word = new Int32Array(sab); this.mine = false; }
  handle(onAcquire, onRelease) {
    const self = this;
    return {
      tryLock(ms) { return self.acquire(ms, onAcquire); },
      waitLock(ms) { if (!self.acquire(ms, onAcquire)) throw new Error('Lock timeout: another process was holding the lock for too long.'); },
      releaseLock() { if (self.mine && onRelease) onRelease(); self.release(); },
      hasLock() { return self.mine; },
    };
  }
  acquire(ms, onAcquire) {
    if (this.mine) return true;   // re-entrant within one request, like Apps Script
    const end = Date.now() + (Number(ms) || 0);
    for (;;) {
      if (Atomics.compareExchange(this.word, 0, 0, 1) === 0) {
        this.mine = true;
        if (onAcquire) onAcquire();
        return true;
      }
      const left = end - Date.now();
      if (left <= 0) return false;
      Atomics.wait(this.word, 0, 1, Math.min(left, 250));
    }
  }
  release() {
    if (!this.mine) return;
    this.mine = false;
    Atomics.store(this.word, 0, 0);
    Atomics.notify(this.word, 0, 1);
  }
}

module.exports = { SharedLock };
