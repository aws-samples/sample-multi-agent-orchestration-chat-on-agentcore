/**
 * Minimal RFC 4180 parser for previews: quoted fields, escaped quotes ("")
 * and newlines inside quotes. Stops after `maxRows` rows.
 */
export function parseDelimited(
  text: string,
  delimiter: string,
  maxRows: number
): { rows: string[][]; hasMore: boolean } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  // A row that consists only of `""` has no field text and no delimiter, so
  // "has the current row consumed any input" must be tracked separately.
  let rowStarted = false;
  let i = 0;

  const endRow = () => {
    row.push(field);
    rows.push(row);
    row = [];
    field = '';
    rowStarted = false;
  };

  for (; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += c;
      }
      continue;
    }
    if (c !== '\n' && c !== '\r') rowStarted = true;
    if (c === '"' && field === '') {
      inQuotes = true;
    } else if (c === delimiter) {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      endRow();
      if (rows.length >= maxRows) {
        return { rows, hasMore: i + 1 < text.length };
      }
    } else {
      field += c;
    }
  }
  if (rowStarted) endRow();
  return { rows, hasMore: false };
}
