/**
 * Fetch that survives the host, so a probe fails for the reason it is testing.
 *
 * The probes hammer a preview from a CI runner and the host regularly resets a
 * connection rather than opening another TLS session. That is not the thing any
 * of them is checking, and letting it fail the run either sends somebody hunting
 * a security bug that is not there or, worse, trains everyone to ignore a red
 * probe. Transport errors are retried and counted; anything the server actually
 * answered is passed straight through untouched.
 */
export function makeFetch({ retries = 3, baseDelayMs = 250, gatewayRetries = 4, retryWrites = false } = {}) {
  const stats = { transportRetries: 0, gatewayRetries: 0, undelivered: 0 };

  const call = async (url, init = {}, attempt = 0, gateway = 0) => {
    try {
      const res = await fetch(url, init);
      // 502/503/504 come from the host's gateway, not the app: a cold start
      // that blew through Netlify's synchronous window, or an instance that is
      // not up yet. The app never answered, so asking again is safe, and the
      // second hit lands on the instance the first one warmed (#44).
      // Only for reads. A 502 on a POST can be the gateway giving up on a
      // function that is still running, and resending it races the first
      // attempt's idempotency record: 24 registrations made 25 agents that way
      // (#51). Writes get one attempt; the warm-up step absorbs the cold start.
      const method = (init.method ?? 'GET').toUpperCase();
      const readOnly = method === 'GET' || method === 'HEAD';
      // (#51). A probe whose writes are its own throwaway rows opts in with
      // retryWrites; the cold start hits new instances all through a run (#44).
      if ((readOnly || retryWrites) && (res.status === 502 || res.status === 503 || res.status === 504) && gateway < gatewayRetries) {
        stats.gatewayRetries++;
        await new Promise((r) => setTimeout(r, 1000 * (gateway + 1)));
        return call(url, init, attempt, gateway + 1);
      }
      return res;
    } catch (err) {
      if (attempt >= retries) {
        stats.undelivered++;
        throw new Error(`undelivered after ${retries} retries: ${err?.cause?.code ?? err}`);
      }
      stats.transportRetries++;
      await new Promise((r) => setTimeout(r, baseDelayMs * (attempt + 1)));
      return call(url, init, attempt + 1, gateway);
    }
  };

  call.stats = stats;
  call.report = () => {
    if (stats.gatewayRetries) {
      console.log(`  (${stats.gatewayRetries} gateway 5xx answer(s) were retried; that is a cold start, not the code under test)`);
    }
    if (stats.transportRetries) {
      console.log(`  (${stats.transportRetries} connection(s) reset and were retried; that is the host, not the code under test)`);
    }
    if (stats.undelivered) {
      console.log(`  note: ${stats.undelivered} request(s) never got through, so this run proved less than it set out to.`);
    }
  };
  return call;
}
