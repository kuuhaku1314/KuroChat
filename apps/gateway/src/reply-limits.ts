// One reply can involve several upstream calls. Progress renews the idle
// clock, never the overall bound on a job or the independent delivery budget.
export const generationLimitMs = 600_000;
export const generationIdleMs = 270_000;
export const deliveryLimitMs = 120_000;
export const transferIdleMs = 25_000;

export const queueLimitMs = 20_000;
export const replyWatchdogMs = generationLimitMs + deliveryLimitMs + 15_000;
// Cover delayed starts, the recovery alarm and settlement before allowing a
// second request on this device. Normal completion releases the lease early.
export const replyLeaseMs = queueLimitMs + replyWatchdogMs + 10_000;

// Updating one timestamp per token is cheaper than rescheduling timers for
// every SSE event. Only actual upstream progress should call progress().
export function idleTimer(limit: number, expire: () => void) {
  let last = Date.now();
  let timer = setTimeout(check, limit);
  function check() {
    const remaining = limit - (Date.now() - last);
    if (remaining > 0) timer = setTimeout(check, remaining);
    else expire();
  }
  return {
    progress: () => { last = Date.now(); },
    stop: () => clearTimeout(timer),
  };
}
