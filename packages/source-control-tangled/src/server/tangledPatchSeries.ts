import { toIsoUtc } from "@t3tools/source-control-core/server/pullRequestUtils";

/** One commit of a `git format-patch` series, as Tangled serves a round's `.patch`. */
export interface TangledSeriesCommit {
  readonly sha: string;
  readonly subject: string;
  /** The author's date, in UTC; null when the header is missing or unreadable. */
  readonly date: string | null;
  /** The commit's own diff, `diff --git` sections only; empty for an empty commit. */
  readonly diff: string;
}

const MESSAGE_START = /^From ([0-9a-f]{40}|[0-9a-f]{64}) Mon Sep 17 00:00:00 2001$/gmu;
const SIGNATURE = "\n-- \n";

/** Header lines, with folded continuations joined. */
function headersOf(message: string): ReadonlyMap<string, string> {
  const headers = new Map<string, string>();
  let last: string | null = null;
  for (const line of message.split("\n").slice(1)) {
    if (line === "") break;
    if (/^[ \t]/u.test(line) && last !== null) {
      headers.set(last, `${headers.get(last)} ${line.trim()}`);
      continue;
    }
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    last = line.slice(0, colon).toLowerCase();
    headers.set(last, line.slice(colon + 1).trim());
  }
  return headers;
}

function diffOf(message: string): string {
  const first = message.indexOf("\ndiff --git ");
  if (first === -1) return "";
  const start = first + 1;
  const end = message.lastIndexOf(SIGNATURE);
  return message.slice(start, end > start ? end + 1 : message.length);
}

/** The commits of a format-patch series, oldest first. */
export function parsePatchSeries(text: string): ReadonlyArray<TangledSeriesCommit> {
  const normalized = text.replace(/\r\n/gu, "\n");
  const starts = [...normalized.matchAll(MESSAGE_START)];
  return starts.map((match, index) => {
    const message = normalized.slice(match.index, starts[index + 1]?.index ?? normalized.length);
    const headers = headersOf(message);
    const date = headers.get("date");
    return {
      sha: match[1]!,
      subject: (headers.get("subject") ?? "").replace(/^\[PATCH[^\]]*\]\s*/u, ""),
      date: date === undefined ? null : toIsoUtcOrNull(date),
      diff: diffOf(message),
    };
  });
}

function toIsoUtcOrNull(value: string): string | null {
  const iso = toIsoUtc(value);
  return iso === value ? null : iso;
}
