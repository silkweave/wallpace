/**
 * Static linter for rule patterns. Patterns are standard JS RegExp source; inputs are capped at
 * MAX_INPUT chars, and this rejects the constructs that make backtracking blow up on that input:
 * nested unbounded quantifiers (`(a+)+`, `(?:\w*\s)*`), backreferences and lookbehind.
 * Not detected: overlapping alternatives under a quantifier (`(a|a)+`); keep alternations literal.
 */
export const MAX_INPUT = 500;
export const MAX_PATTERN = 300;

export function lintPattern(source: string): string | null {
  if (source.length === 0) return "empty pattern";
  if (source.length > MAX_PATTERN) return `longer than ${MAX_PATTERN} chars`;
  try { new RegExp(source, "iu"); } catch (e) { return `invalid: ${(e as Error).message}`; }
  if (/\\[1-9]|\\k</.test(source)) return "backreferences are not allowed";
  if (/\(\?<[=!]/.test(source)) return "lookbehind is not allowed";

  // Walk groups: a group whose body holds a quantifier and which is itself quantified is nested.
  const stack: { quantified: boolean }[] = [{ quantified: false }];
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    if (ch === "\\") { i++; continue; }
    if (ch === "[") { // skip a character class
      i++;
      while (i < source.length && source[i] !== "]") { if (source[i] === "\\") i++; i++; }
      continue;
    }
    if (ch === "(") { stack.push({ quantified: false }); continue; }
    if (ch === ")") {
      const inner = stack.pop()!;
      const next = source[i + 1];
      const isQuant = next === "*" || next === "+" || next === "?" || next === "{";
      const unbounded = next === "*" || next === "+" || (next === "{" && /^\{\d+,\}/.test(source.slice(i + 1)));
      if (inner.quantified && unbounded) return "nested quantifier";
      if (inner.quantified || isQuant) stack[stack.length - 1]!.quantified = true;
      continue;
    }
    if (ch === "*" || ch === "+" || ch === "{") stack[stack.length - 1]!.quantified = true;
  }
  return null;
}
