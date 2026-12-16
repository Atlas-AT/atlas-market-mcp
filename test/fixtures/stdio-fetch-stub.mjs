// Preloaded with `node --import` into the built server for the stdio test: replaces global fetch so the
// child process never reaches the network. Writes only to stderr; stdout must stay JSON-RPC.
const levels = (start, step, n) =>
  Array.from({ length: n }, (_, i) => [String(+(start + step * i).toFixed(6)), String(1 + i)]);

globalThis.fetch = async (input) => {
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const u = new URL(href);
  if (u.host === "fapi.binance.com" && u.pathname === "/fapi/v1/depth") {
    const limit = Number(u.searchParams.get("limit"));
    process.stderr.write(`STUB depth limit=${limit}\n`);
    const now = Date.now();
    const body = { lastUpdateId: 1, E: now, T: now, bids: levels(45390, -0.1, limit), asks: levels(45390.1, 0.1, limit) };
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  }
  process.stderr.write(`STUB unmocked ${href}\n`);
  return new Response(JSON.stringify({ code: -1, msg: "not mocked" }), { status: 404 });
};
