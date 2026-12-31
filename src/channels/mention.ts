/**
 * `@name` in what an agent writes, and the people it stands for (docs/spec.md 4.2).
 *
 * The core finds which written names are people in the chat; adapters find the same spots again
 * with only those people and write each one the platform's way. Both sides use `mentionSpots`, so
 * they always agree on where the mentions are.
 */

/** One person the text @-mentions. */
export interface Mention {
  /** Their platform user ID on this bot. */
  readonly id: string;
  /** The name as written after `@`. */
  readonly name: string;
}

export interface MentionSpot {
  /** Index of the `@`. */
  readonly start: number;
  /** Index just after the name. */
  readonly end: number;
  readonly mention: Mention;
}

const WORD = /[A-Za-z0-9_]/;
/** Before an `@` that is part of an address or a handle, not a mention: `a@b.com`, `x@y`. */
const ADDRESS = /[A-Za-z0-9._%+-]/;

/**
 * Where `@name` stands for one of `mentions`. The longest name wins, so `@Bob Smith` is not `@Bob`.
 * Case does not matter. A name ending in a letter or digit must not run on into another one
 * (`@Bob` is not in `@Bobby`); CJK names may be followed by anything, as people write them.
 * Code spans and fenced blocks are left alone, and so are e-mail addresses.
 */
export function mentionSpots(text: string, mentions: readonly Mention[]): MentionSpot[] {
  if (!mentions.length || !text.includes("@")) return [];
  const sorted = [...mentions].filter((m) => m.name).sort((a, b) => b.name.length - a.name.length);
  const code = codeRanges(text);
  const spots: MentionSpot[] = [];
  let i = text.indexOf("@");
  while (i !== -1) {
    const inCode = code.some(([from, to]) => i >= from && i < to);
    const prev = i > 0 ? (text[i - 1] as string) : "";
    let next = i + 1;
    if (!inCode && !ADDRESS.test(prev)) {
      for (const mention of sorted) {
        const end = i + 1 + mention.name.length;
        if (text.slice(i + 1, end).toLowerCase() !== mention.name.toLowerCase()) continue;
        const last = mention.name.at(-1) as string;
        if (WORD.test(last) && WORD.test(text[end] ?? "")) continue;
        spots.push({ start: i, end, mention });
        next = end;
        break;
      }
    }
    i = text.indexOf("@", next);
  }
  return spots;
}

/** The text with each mention written by `render`; everything else as it was. */
export function renderMentions(
  text: string,
  mentions: readonly Mention[] | undefined,
  render: (mention: Mention) => string,
): string {
  const spots = mentionSpots(text, mentions ?? []);
  if (!spots.length) return text;
  let out = "";
  let at = 0;
  for (const spot of spots) {
    out += text.slice(at, spot.start) + render(spot.mention);
    at = spot.end;
  }
  return out + text.slice(at);
}

/** `[from, to)` of fenced code blocks and inline code spans. */
export function codeRanges(text: string): [number, number][] {
  const ranges: [number, number][] = [];
  for (const m of text.matchAll(/```[\s\S]*?(?:```|$)|`[^`\n]*`/g)) ranges.push([m.index, m.index + m[0].length]);
  return ranges;
}

/**
 * Whether the text @-mentions one of `own` names as plain text, where the chat app reported no
 * mention: a person typed `@name` without picking it from the list, or a bot on another computer
 * could only write the name (docs/spec.md 4.2). `others` are the names of everyone else there, so
 * the longest name written wins (`@Cat - Multica` is someone else, not `@Cat`), and a name both
 * this agent and someone else go by is nobody's. Code and e-mail addresses never count.
 */
export function mentionsOwnName(
  text: string,
  own: readonly (string | null | undefined)[],
  others: readonly (string | null | undefined)[],
): boolean {
  if (!text.includes("@")) return false;
  const clean = (names: readonly (string | null | undefined)[]) =>
    // A handle shown with its `@` (Telegram's `@name_bot`) is written the same way after one.
    new Set(names.map((n) => n?.trim().replace(/^@/, "").toLowerCase()).filter((n): n is string => Boolean(n)));
  const theirs = clean(others);
  const mine = [...clean(own)].filter((n) => !theirs.has(n));
  if (!mine.length) return false;
  const candidates: Mention[] = [
    ...mine.map((name) => ({ id: "\0self", name })),
    ...[...theirs].map((name) => ({ id: "\0other", name })),
  ];
  return mentionSpots(text, candidates).some((spot) => spot.mention.id === "\0self");
}

/** Group-wide mentions that name no one person: `@all`, `@所有人` and the like. Lowercase. */
export const EVERYONE: ReadonlySet<string> = new Set(["all", "everyone", "here", "channel", "所有人", "全体成员"]);

/**
 * Whether the text calls on everyone in the group with a plain `@所有人`, `@全体成员`, `@all`,
 * `@everyone`, `@here` or `@channel`, as the chat app writes a group-wide mention out, or as a
 * person typed it (docs/spec.md 4.2). Whole words only (`@allen` is not `@all`); code and e-mail
 * addresses never count.
 */
export function mentionsEveryone(text: string): boolean {
  if (!text.includes("@")) return false;
  const candidates = [...EVERYONE].map((name) => ({ id: "\0all", name }));
  return mentionSpots(text, candidates).length > 0;
}

/**
 * The text with any `@name` of `own` at its start taken off, for reading a command written to
 * the agent in a group (`@Alex /stop`). The text the agent sees keeps the mention as written.
 */
export function withoutLeadingMentions(text: string, own: readonly (string | null | undefined)[]): string {
  const names = [...new Set(own.map((n) => n?.trim().replace(/^@/, "")).filter((n): n is string => Boolean(n)))];
  const candidates = names.map((name) => ({ id: "\0self", name }));
  let rest = text.trim();
  for (;;) {
    const spot = mentionSpots(rest, candidates)[0];
    if (spot?.start !== 0) return rest;
    rest = rest.slice(spot.end).trim();
  }
}
