/**
 * Every text run of an assistant's turn, as the page shows them (P6): all a
 * turn said stays, in the order it said it — a reply's body is only its
 * last run, its conclusion.
 *
 * A push and a checkpoint each carry the whole list. A newer one can
 * have fewer runs after a refusal or retry. A line the turn wrote can
 * still be ahead of the last checkpoint, especially on a lost connection.
 * Older replies that kept no list rely on their lines and the reply body.
 *
 * Pure, so every case is a unit test.
 */

import type { LiveTurn } from "@/contexts/personal-agent-context"
import type { ReplyText, TimelineRow } from "@/lib/types"

export type { LiveTurn }

/** Where a body that never recorded its run's ordinal stands: last. */
export const BODY_LAST = Number.MAX_SAFE_INTEGER

/** Where a line a turn wrote stands among the turn's steps, as the line
 *  records it (`data.turn`): the step the turn was on when it wrote the
 *  line, and the text it had written last before — `null` for a line
 *  written outside a turn, or before lines recorded it. */
export interface TurnMark {
  n: number
  ver: number | null
  said: { n: number; text: string } | null
}

export function turnMarkOf(row: TimelineRow): TurnMark | null {
  const turn = row.data?.turn
  if (!turn || typeof turn !== "object") return null
  const t = turn as Record<string, unknown>
  if (typeof t.n !== "number" || !Number.isFinite(t.n)) return null
  const said = runOf(t.said)
  const ver = typeof t.ver === "number" && Number.isFinite(t.ver) ? t.ver : null
  return { n: t.n, ver, said: said && said.text.trim() !== "" ? said : null }
}

function runOf(raw: unknown): ReplyText | null {
  if (!raw || typeof raw !== "object") return null
  const o = raw as Record<string, unknown>
  return typeof o.n === "number" &&
    Number.isFinite(o.n) &&
    typeof o.text === "string"
    ? { n: o.n, text: o.text }
    : null
}

/** A row's `texts`, well-formed entries only; `null` when it has none (a
 *  row an older codeg wrote). */
export function textsOf(raw: unknown): ReplyText[] | null {
  if (!Array.isArray(raw)) return null
  const out: ReplyText[] = []
  for (const t of raw) {
    const run = runOf(t)
    if (run) out.push(run)
  }
  return out
}

function stateOf(row: TimelineRow): string | null {
  const s = row.data?.state
  return typeof s === "string" ? s : null
}

/** The ordinal of a settled reply's conclusion — its body: the run it
 *  recorded, or last for a row that recorded none. `null` while it runs,
 *  or for one that wrote nothing. */
export function conclusionOf(row: TimelineRow): number | null {
  if (row.kind !== "reply") return null
  if (stateOf(row) === "running" || row.body.trim() === "") return null
  const n = row.data?.last_text_n
  return typeof n === "number" && Number.isFinite(n) ? n : BODY_LAST
}

function chars(text: string): number {
  return Array.from(text).length
}

/**
 * Every text run of reply `row`'s turn, in order. `live` is the last push
 * for it (none for a page that cannot hear the engine); `lines` the turn's
 * lines (messages it sent, work it handed out), whose kept runs fill in.
 */
export function turnTexts(
  row: TimelineRow,
  live: LiveTurn | undefined,
  lines: readonly TimelineRow[]
): ReplyText[] {
  const data = row.data
  const byN = new Map<number, string>()
  const state = stateOf(row)
  const running = state === "running"
  const ver =
    typeof data?.ver === "number" && Number.isFinite(data.ver) ? data.ver : -1
  const push = running && live && live.ver > ver ? live : null
  const version = push?.ver ?? ver
  const texts =
    push && (push.ver > 0 || push.texts.length > 0)
      ? push.texts
      : textsOf(data?.texts)
  for (const t of texts ?? []) byN.set(t.n, t.text)

  // A line can only add to a complete snapshot if it saw a later version.
  // Older lines have no version. Keep their fallback for replies without
  // runs, incomplete early checkpoints and turns interrupted offline.
  for (const line of lines) {
    const mark = turnMarkOf(line)
    if (!mark?.said) continue
    const { n, text } = mark.said
    if (texts) {
      if (!running && state !== "interrupted") continue
      if (mark.ver != null) {
        if (mark.ver <= version) continue
      } else {
        const beforeFirst = running && !live && n < (texts[0]?.n ?? 0)
        const offline = state === "interrupted" && ver < 0
        if (!beforeFirst && !offline) continue
      }
    }
    const held = byN.get(n)
    if (held == null || chars(text) > chars(held)) byN.set(n, text)
  }

  if (running && !texts) {
    // A checkpoint from before runs were kept has only its last text and step.
    const current = stepText(push?.current ?? data?.current)
    for (const run of [runOf(data?.last_text), current]) {
      if (run?.text.trim() && !byN.has(run.n)) byN.set(run.n, run.text)
    }
  } else if (!running && row.body.trim() !== "") {
    const last = data?.last_text_n
    if (typeof last === "number" && Number.isFinite(last))
      byN.set(last, row.body)
    else if (!texts) byN.set(BODY_LAST, row.body)
  }
  return [...byN]
    .filter(([, text]) => text.trim() !== "")
    .sort((a, b) => a[0] - b[0])
    .map(([n, text]) => ({ n, text }))
}

function stepText(raw: unknown): ReplyText | null {
  if (!raw || typeof raw !== "object") return null
  const o = raw as Record<string, unknown>
  return o.t === "text" && typeof o.n === "number" && typeof o.text === "string"
    ? { n: o.n, text: o.text }
    : null
}

/** A part of a turn, between the lines it wrote: the runs with an ordinal
 *  past `lo`, up to `hi` (a run and a line at one step: the run first). */
export interface TurnPart {
  lo: number
  hi: number
  /** The lines whose kept runs fill the turn's texts. */
  lines: readonly TimelineRow[]
}

/** The whole of a turn that wrote no lines. */
export const WHOLE_TURN: TurnPart = { lo: -Infinity, hi: Infinity, lines: [] }

/** The runs of `texts` in `part`. */
export function textsIn(
  texts: readonly ReplyText[],
  part: Pick<TurnPart, "lo" | "hi">
): ReplyText[] {
  return texts.filter((t) => t.n > part.lo && t.n <= part.hi)
}

/** Text so far that may yet be a routine's `[[silent]]`. */
export function silentSoFar(text: string): boolean {
  const t = text.trim()
  return t.length > 0 && "[[silent]]".startsWith(t)
}

/** A run that is the "nothing to say" mark alone (as the server reads it:
 *  its words without spaces, a full stop after it allowed) — never words
 *  to show. */
export function isSilentMark(text: string): boolean {
  const t = text.replace(/\s+/g, "")
  return t === "[[silent]]" || t === "[[silent]]."
}
