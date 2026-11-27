// JSON parsing with a line and column for syntax errors, for hand-edited config files.

export type JsonParseResult = { ok: true; value: unknown } | { ok: false; error: string; line: number; column: number };

/** 1-based line and column of a character offset. */
export function lineColumnAt(text: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let lineStart = 0;
  for (let index = 0; index < clamped; index += 1) {
    if (text.charCodeAt(index) === 10) {
      line += 1;
      lineStart = index + 1;
    }
  }
  return { line, column: clamped - lineStart + 1 };
}

/**
 * Parses JSON. On a syntax error, returns a short message and where it is ("line 3, column 5").
 * V8 includes the position in most messages but not all (e.g. `Unexpected token`), so the
 * position comes from a small scanner that finds the first offending character.
 */
export function parseJson(text: string): JsonParseResult {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  try {
    return { ok: true, value: JSON.parse(source) };
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    const reported = /at position (\d+)/.exec(raw);
    const offset = reported ? Number(reported[1]) : findSyntaxErrorOffset(source);
    const message = raw
      .replace(/\s*in JSON at position \d+(?: \(line \d+ column \d+\))?/, "")
      .replace(/\s*at position \d+(?: \(line \d+ column \d+\))?/, "")
      .replace(/, "[\s\S]*" is not valid JSON$/, "");
    const { line, column } = lineColumnAt(source, offset);
    return { ok: false, error: message || "invalid JSON", line, column };
  }
}

/** Offset of the first character that makes `text` invalid JSON (text.length when it ends early). */
export function findSyntaxErrorOffset(text: string): number {
  let pos = 0;

  class Stop extends Error {
    constructor(readonly at: number) {
      super("stop");
    }
  }
  const fail = (at = pos): never => {
    throw new Stop(at);
  };
  const skipWhitespace = () => {
    while (pos < text.length && " \t\n\r".includes(text[pos])) pos += 1;
  };
  const literal = (word: string) => {
    for (let index = 0; index < word.length; index += 1) {
      if (text[pos] !== word[index]) fail();
      pos += 1;
    }
  };
  const string = () => {
    pos += 1; // opening quote
    while (pos < text.length) {
      const char = text[pos];
      if (char === '"') {
        pos += 1;
        return;
      }
      if (char === "\\") {
        const next = text[pos + 1];
        if (next === "u") {
          if (!/^[0-9a-fA-F]{4}$/.test(text.slice(pos + 2, pos + 6))) fail(pos + 1);
          pos += 6;
        } else if (next !== undefined && '"\\/bfnrt'.includes(next)) {
          pos += 2;
        } else {
          fail(pos + 1);
        }
        continue;
      }
      if (char.charCodeAt(0) < 0x20) fail();
      pos += 1;
    }
    fail(text.length);
  };
  const number = () => {
    const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(pos));
    if (!match) fail();
    pos += match![0].length;
  };
  const value = (): void => {
    skipWhitespace();
    const char = text[pos];
    if (char === undefined) fail(text.length);
    if (char === "{") {
      pos += 1;
      skipWhitespace();
      if (text[pos] === "}") {
        pos += 1;
        return;
      }
      for (;;) {
        skipWhitespace();
        if (text[pos] !== '"') fail(pos < text.length ? pos : text.length);
        string();
        skipWhitespace();
        if (text[pos] !== ":") fail();
        pos += 1;
        value();
        skipWhitespace();
        if (text[pos] === ",") {
          pos += 1;
          continue;
        }
        if (text[pos] === "}") {
          pos += 1;
          return;
        }
        fail();
      }
    }
    if (char === "[") {
      pos += 1;
      skipWhitespace();
      if (text[pos] === "]") {
        pos += 1;
        return;
      }
      for (;;) {
        value();
        skipWhitespace();
        if (text[pos] === ",") {
          pos += 1;
          continue;
        }
        if (text[pos] === "]") {
          pos += 1;
          return;
        }
        fail();
      }
    }
    if (char === '"') return string();
    if (char === "t") return literal("true");
    if (char === "f") return literal("false");
    if (char === "n") return literal("null");
    return number();
  };

  try {
    value();
    skipWhitespace();
    return pos < text.length ? pos : text.length;
  } catch (error) {
    if (error instanceof Stop) return error.at;
    throw error;
  }
}
