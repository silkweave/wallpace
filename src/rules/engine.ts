import { shortHash } from "../util/hash.ts";
import { lintPattern, MAX_INPUT } from "./lint.ts";

/**
 * Pure rules engine, shared by the indexer and (later) hooks. A rules file maps prompt text to a coarse
 * kind and a size tier. Only the resulting labels and the ids of matched rules leave this module.
 */
export const KINDS = ["feature", "bugfix", "refactor", "test", "docs", "ops", "research", "chore"] as const;
export const SIZES = ["S", "M", "L"] as const;
export type Kind = (typeof KINDS)[number] | "unclassified";
export type Size = (typeof SIZES)[number];

export interface Label {
  kind: Kind;
  size: Size;
  /** Ids of matched rules plus the length bucket (`len.S|M|L`). */
  features: string[];
}

interface Rule { id: string; kind: Kind | null; size: Size | null; weight: number; any: RegExp[]; none: RegExp[] }

export interface Ruleset {
  /** Hash of the parsed rules; stored with every label so history can be relabelled when it changes. */
  version: string;
  rules: Rule[];
  /** Prompts matching any of these carry no task (harness commands like /clear): they get no label. */
  ignore: RegExp[];
  /** Prompt length (chars) at which the length-derived size becomes M and L. */
  sizeByLength: { M: number; L: number };
  /**
   * Prompts matching any of these are messages from another agent, not from a person: for hosts that deliver
   * agent messages as plain prompts without a structured origin. Local configuration (`<home>/origins.yaml`);
   * empty by default, since the envelope format belongs to the host.
   */
  peerPrompts: RegExp[];
}

const RULE_ID = /^[a-z0-9][\w.\-]{0,63}$/;

/** Parse and validate a rules file (YAML). Throws one error listing every problem. */
export function parseRules(text: string, overlay: { peer_prompts?: unknown } = {}): Ruleset {
  const doc = Bun.YAML.parse(text) as any;
  const errors: string[] = [];
  if (!doc || typeof doc !== "object" || !Array.isArray(doc.rules)) throw new Error("rules: expected a mapping with a `rules` list");
  const sbl = doc.size_by_length ?? { M: 200, L: 1200 };
  if (!(Number.isInteger(sbl.M) && Number.isInteger(sbl.L) && 0 < sbl.M && sbl.M < sbl.L)) errors.push("size_by_length: need integers 0 < M < L");

  const ignore = (doc.ignore ?? []).flatMap((p: unknown, j: number) => {
    const problem = typeof p === "string" ? lintPattern(p) : "not a string";
    if (problem) { errors.push(`ignore[${j}]: ${problem}`); return []; }
    return [new RegExp(p as string, "iu")];
  });
  const peerList = [...(Array.isArray(doc?.peer_prompts) ? doc.peer_prompts : []), ...(Array.isArray(overlay.peer_prompts) ? overlay.peer_prompts : [])];
  if (overlay.peer_prompts !== undefined && !Array.isArray(overlay.peer_prompts)) errors.push("peer_prompts: expected a list of patterns");
  const peerPrompts = peerList.flatMap((p: unknown, j: number) => {
    const problem = typeof p === "string" ? lintPattern(p) : "not a string";
    if (problem) { errors.push(`peer_prompts[${j}]: ${problem}`); return []; }
    return [new RegExp(p as string, "iu")];
  });
  const seen = new Set<string>();
  const rules: Rule[] = [];
  doc.rules.forEach((r: any, i: number) => {
    const where = `rules[${i}]${typeof r?.id === "string" ? ` (${r.id})` : ""}`;
    if (!r || typeof r !== "object") return errors.push(`${where}: not a mapping`);
    if (typeof r.id !== "string" || !RULE_ID.test(r.id)) errors.push(`${where}: id must match ${RULE_ID}`);
    else if (seen.has(r.id)) errors.push(`${where}: duplicate id`);
    else seen.add(r.id);
    if (r.kind === undefined && r.size === undefined) errors.push(`${where}: needs kind or size`);
    if (r.kind !== undefined && !(KINDS as readonly string[]).includes(r.kind)) errors.push(`${where}: unknown kind ${JSON.stringify(r.kind)}`);
    if (r.size !== undefined && !(SIZES as readonly string[]).includes(r.size)) errors.push(`${where}: unknown size ${JSON.stringify(r.size)}`);
    const weight = r.weight ?? 1;
    if (typeof weight !== "number" || !(weight > 0 && weight <= 10)) errors.push(`${where}: weight must be in (0, 10]`);
    const compile = (field: string, list: unknown, required: boolean): RegExp[] => {
      if (list === undefined && !required) return [];
      if (!Array.isArray(list) || (required && list.length === 0)) { errors.push(`${where}: ${field} must be a non-empty list of patterns`); return []; }
      return list.flatMap((p, j) => {
        if (typeof p !== "string") { errors.push(`${where}.${field}[${j}]: not a string`); return []; }
        const problem = lintPattern(p);
        if (problem) { errors.push(`${where}.${field}[${j}]: ${problem}`); return []; }
        return [new RegExp(p, "iu")];
      });
    };
    const any = compile("any", r.any, true);
    const none = compile("none", r.none, false);
    rules.push({ id: r.id, kind: r.kind ?? null, size: r.size ?? null, weight, any, none });
  });
  if (errors.length > 0) throw new Error(`invalid rules:\n  ${errors.join("\n  ")}`);

  const canonical = JSON.stringify({
    sbl, ignore: ignore.map(String), rules: rules.map((r) => ({ ...r, any: r.any.map(String), none: r.none.map(String) })),
    // Only part of the version when set, so existing indexes stay valid without local peer patterns.
    ...(peerPrompts.length ? { peer: peerPrompts.map(String) } : {}),
  });
  return { version: shortHash(canonical), rules, ignore, sizeByLength: { M: sbl.M, L: sbl.L }, peerPrompts };
}

/**
 * Label a prompt. Kind and size are each the highest summed weight over matched rules (ties go to the
 * earlier rule). Without a size rule, size comes from prompt length. Ignored prompts return null.
 * Text is read here and dropped.
 */
/** Whether a prompt is an agent message by the local peer patterns. Text is read here and dropped. */
export const isPeerPrompt = (text: string, rs: Ruleset): boolean => rs.peerPrompts.some((re) => re.test(text.slice(0, MAX_INPUT)));

export function classify(text: string, rs: Ruleset): Label | null {
  const input = text.slice(0, MAX_INPUT);
  if (rs.ignore.some((re) => re.test(input))) return null;
  const features: string[] = [];
  const kindScore = new Map<Kind, number>(), sizeScore = new Map<Size, number>();
  for (const r of rs.rules) {
    if (!r.any.some((re) => re.test(input)) || r.none.some((re) => re.test(input))) continue;
    features.push(r.id);
    if (r.kind) kindScore.set(r.kind, (kindScore.get(r.kind) ?? 0) + r.weight);
    if (r.size) sizeScore.set(r.size, (sizeScore.get(r.size) ?? 0) + r.weight);
  }
  const best = <K>(m: Map<K, number>): K | null => {
    let top: K | null = null, score = 0;
    for (const [k, v] of m) if (v > score) { top = k; score = v; }
    return top;
  };
  const len = text.trim().length;
  const lenSize: Size = len >= rs.sizeByLength.L ? "L" : len >= rs.sizeByLength.M ? "M" : "S";
  features.push(`len.${lenSize}`);
  return { kind: best(kindScore) ?? "unclassified", size: best(sizeScore) ?? lenSize, features };
}
