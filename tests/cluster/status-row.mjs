// Reads one workspace's row of `adm list`/`adm status` by column name, so a
// new column (HARNESS, TASK-240) doesn't break a test reading another one.
// Columns are aligned under their headers, which are separated by 2+ spaces.
export function statusRow(text, name) {
  const lines = text.split("\n");
  const header = lines.find((line) => line.startsWith("NAME "));
  if (!header) throw new Error(`no NAME header in:\n${text}`);
  const columns = [...header.matchAll(/\S+(?: \S+)*/g)].map((match) => ({ name: match[0], start: match.index }));
  const line = lines.find((candidate) => candidate.split(/\s+/)[0] === name);
  if (!line) throw new Error(`no row for ${name} in:\n${text}`);
  return Object.fromEntries(
    columns.map((column, index) => [column.name, line.slice(column.start, columns[index + 1]?.start).trim()]),
  );
}
