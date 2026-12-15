import { describe, expect, it } from "vitest";
import { toCsv } from "../src/csv.js";
import { callTool } from "../src/tools.js";

describe("toCsv", () => {
  it("quotes commas, quotes and newlines; null/undefined are empty", () => {
    expect(toCsv(["a", "b", "c"], [{ a: 'x,"y"', b: "line\n2", c: null }])).toBe(
      'a,b,c\n"x,""y""","line\n2",',
    );
  });
  it("empty results still emit a stable header", () => {
    expect(toCsv(["symbol", "error"], [])).toBe("symbol,error");
  });
  it("partial-failure rows keep the error column", () => {
    expect(toCsv(["symbol", "ok", "error"], [
      { symbol: "BTC", ok: true, error: "" },
      { symbol: "XXX", ok: false, error: "unknown_symbol: no market" },
    ])).toContain("XXX,false,unknown_symbol: no market");
  });
});

describe("format input", () => {
  it("rejects an invalid format strictly", async () => {
    const res = await callTool("get_funding", { symbols: ["BTC"], format: "xml" });
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("format");
  });
});
