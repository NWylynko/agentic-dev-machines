// Whether Claude Code's input box is empty (ADM-201), read off its screen,
// the only place that shows it. ADM types /clear into that box, so text a
// person left there would be sent along with it.
//
// Only the one screen an empty box has counts as empty: a border, `❯` with
// the cursor right after it and nothing else but Claude's own suggestion,
// a border. Everything else (a draft, a paste, shell mode, a dialog, the
// agents view, a Claude that draws it differently) is "not empty".
// Tests: test/bot-clear-chat.test.mjs, with the pinned Claude.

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
