/** A JSON object, as opposed to an array, a primitive, or null. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Removes comments and trailing commas outside strings, so JSONC parses as JSON. */
function stripJsonc(text: string): string {
  return withoutTrailingCommas(withoutComments(text));
}

function withoutComments(text: string): string {
  let output = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index] ?? "";
    const next = text[index + 1];
    if (char === '"') {
      const end = stringEnd(text, index);
      output += text.slice(index, end);
      index = end;
    } else if (char === "/" && next === "/") {
      while (index < text.length && text[index] !== "\n") index++;
    } else if (char === "/" && next === "*") {
      const close = text.indexOf("*/", index + 2);
      index = close === -1 ? text.length : close + 2;
    } else {
      output += char;
      index++;
    }
  }
  return output;
}

/** Whitespace and a closing bracket, matched exactly at `lastIndex`. */
const CLOSING = /\s*[}\]]/y;

function withoutTrailingCommas(text: string): string {
  let output = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index] ?? "";
    if (char === '"') {
      const end = stringEnd(text, index);
      output += text.slice(index, end);
      index = end;
      continue;
    }
    CLOSING.lastIndex = index + 1;
    if (char !== "," || !CLOSING.test(text)) output += char;
    index++;
  }
  return output;
}

/** The index just past the string literal that starts at `start`. */
function stringEnd(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length) {
    if (text[index] === "\\") index += 2;
    else if (text[index] === '"') return index + 1;
    else index++;
  }
  return index;
}

/** Parses JSON or JSONC, returning undefined for anything invalid. */
export function parseJsonc(text: string): unknown {
  try {
    return JSON.parse(stripJsonc(text.replace(/^\uFEFF/, "")));
  } catch {
    return undefined;
  }
}
