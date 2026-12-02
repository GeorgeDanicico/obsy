import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// An unclosed block (e.g. a lost `}` after a merge) silently scopes every later rule to it:
// in Dec 2026 the Services styles ended up inside a mobile-only @media and broke the desktop layout.
describe("app/globals.css", () => {
  it("has balanced braces", () => {
    const css = readFileSync(path.join(__dirname, "globals.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    let depth = 0;
    for (const [index, char] of [...css].entries()) {
      if (char === "{") depth += 1;
      if (char === "}") depth -= 1;
      expect(depth, `unexpected } at offset ${index}`).toBeGreaterThanOrEqual(0);
    }
    expect(depth, "unclosed { in globals.css").toBe(0);
  });
});
