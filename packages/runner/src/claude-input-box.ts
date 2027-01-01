// What is in Claude Code's input box, read off its screen, the only place that
// shows it. ADM types prompts and /clear into that box, so text a person left
// there would be sent along with them.
//
// isEmptyInputBox is for /clear (ADM-201). Only the one screen an empty box
// has counts as empty: a border, `❯` with the cursor right after it and
// nothing else but Claude's own suggestion, a border. Everything else (a
// draft, a paste, shell mode, a dialog, the agents view, a Claude that draws
// it differently) is "not empty".
//
// readInputBox is for a prompt (ADM-275), which also goes in during a turn. It
// is the other way round: a normal box must never pass for no box, or every
// report to that agent would be refused.
// Tests: test/bot-clear-chat.test.mjs, test/bot-draft-in-input-box.test.mjs and
// test/bot-draft-and-clear.test.mjs, with the pinned Claude.

type Cell = { char: string; dim: boolean; colored: boolean };

/** The characters of `tmux capture-pane -e`, with the styles that matter. */
function readCells(capture: string): Cell[][] {
  let dim = false;
  let colored = false;
  const style = (codes: number[]) => {
    for (let at = 0; at < codes.length; at++) {
      const code = codes[at]!;
      if (code === 0) dim = colored = false;
      else if (code === 2) dim = true;
      else if (code === 22) dim = false;
      else if (code === 39) colored = false;
      else if ((code >= 30 && code <= 37) || (code >= 90 && code <= 97))
        colored = true;
      else if (code === 38 || code === 48) {
        if (code === 38) colored = true;
        // Skip the colour itself: 5;N or 2;R;G;B.
        at += codes[at + 1] === 5 ? 2 : 4;
      }
    }
  };
  // tmux writes a style only where it changes, across lines too.
  return capture.split("\n").map((line) => {
    const cells: Cell[] = [];
    for (const [, codes, char] of line.matchAll(/\x1b\[([\d;]*)m|(.)/gu)) {
      if (codes !== undefined) style(codes.split(";").map(Number));
      else cells.push({ char: char!, dim, colored });
    }
    return cells;
  });
}

const isBorder = (cells: Cell[] | undefined) =>
  /^───.*─$/u.test(
    (cells ?? [])
      .map(({ char }) => char)
      .join("")
      .trimEnd(),
  );

export function isEmptyInputBox(
  capture: string,
  cursor: { x: number; y: number },
) {
  const rows = readCells(capture);
  const row = rows[cursor.y];
  if (!row || !isBorder(rows[cursor.y - 1]) || !isBorder(rows[cursor.y + 1]))
    return false;
  const [prompt, space, underCursor, ...rest] = row;
  if (prompt?.char !== "❯" || prompt.colored || cursor.x !== 2) return false;
  if (space && space.char.trim()) return false;
  const written = rest.filter(({ char }) => char.trim());
  // A suggestion is dim, but for the character under the cursor.
  return underCursor?.char.trim()
    ? written.length > 0 && written.every((cell) => cell.dim)
    : written.length === 0;
}

export type InputBox =
  /** Another screen has the keyboard: a menu, a search, the agents view. */
  | "none"
  /** The window is too low for Claude to draw its box. */
  | "hidden"
  | {
      draft: boolean;
      /** Nothing in it but Claude's own hint, and the cursor at its start. */
      empty: boolean;
      /** Claude's shell mode (`!`): what is sent runs as a command. */
      shell: boolean;
      /** Claude has a draft put aside with ctrl+s; it has room for one. */
      stashed: boolean;
    };

/** From this many rows on Claude shows its box's upper border (measured: 6). */
const ROWS_THAT_SHOW_THE_BOX = 8;

export function readInputBox(
  capture: string,
  cursor: { x: number; y: number },
  windowRows: number,
): InputBox {
  const rows = readCells(capture);
  // The cursor is in the box. A long draft's border says `↑ 24 more`, and a
  // low window cuts off the lower one. A draft's own lines are indented.
  const top = rows.findLastIndex((row, y) => y < cursor.y && isBorder(row));
  const border = rows[top];
  const first = rows[top + 1]?.[0]?.char;
  const scrolled = border?.some(({ char }) => char === "↑");
  // The agents view has a box for a new session's task, with a dim border.
  if (
    !border ||
    border[0]!.dim ||
    !(first === "❯" || first === "!" || scrolled)
  )
    return windowRows < ROWS_THAT_SHOW_THE_BOX ? "hidden" : "none";
  const below = rows.findIndex((row, y) => y > top && isBorder(row));
  const bottom = below < 0 ? rows.length : below;
  const written = rows
    .slice(top + 1, bottom)
    .flatMap((row, line) =>
      row.filter(
        ({ char }, x) =>
          char.trim() &&
          !(line === 0 && x === 0 && !scrolled) &&
          !(top + 1 + line === cursor.y && x === cursor.x),
      ),
    );
  const underCursor = rows[cursor.y]?.[cursor.x]?.char.trim();
  // What Claude itself writes there, a suggestion or a hint, is dim, but for
  // the character under the cursor.
  const hint = written.length > 0 && written.every(({ dim }) => dim);
  const notices = [rows[top - 1], ...rows.slice(bottom + 1)];
  const draft = !hint && (written.length > 0 || Boolean(underCursor));
  return {
    draft,
    empty:
      !draft &&
      !scrolled &&
      first === "❯" &&
      cursor.y === top + 1 &&
      cursor.x === 2,
    shell: first === "!",
    stashed: notices.some((row) =>
      /draft stashed\s*$/.test((row ?? []).map(({ char }) => char).join("")),
    ),
  };
}

/**
 * Whether the draft that was stashed is in the box again. After /clear Claude
 * draws its whole screen anew: a box that isn't there yet, or is still empty,
 * doesn't count, or the draft could come back into the prompt typed next.
 */
export function isDraftBack(box: InputBox, putAsideByAdm: boolean) {
  return (
    typeof box === "object" && !box.stashed && (box.draft || !putAsideByAdm)
  );
}
