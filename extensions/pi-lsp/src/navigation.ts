import { isAbsolute, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { DocumentSymbol, Hover, Location, LocationLink, Position, SymbolInformation } from "vscode-languageserver-protocol";

const MAX_RESULTS = 30;
const MAX_BYTES = 8_192;

type SymbolRow = { name: string; uri: string; position: Position; selectable: boolean };

function clip(value: string, bytes: number): string {
  if (Buffer.byteLength(value) <= bytes) return value;
  return `${Buffer.from(value).subarray(0, bytes - 6).toString("utf8").replace(/\ufffd$/, "")}\n…`;
}

export function boundedList(rows: string[], empty: string): string {
  if (!rows.length) return empty;
  const result: string[] = [];
  let size = 0;
  for (const row of rows.slice(0, MAX_RESULTS)) {
    const bytes = Buffer.byteLength(row) + 1;
    if (size + bytes > MAX_BYTES - 100) {
      if (!result.length) result.push(clip(row, MAX_BYTES - 100));
      break;
    }
    result.push(row);
    size += bytes;
  }
  if (result.length < rows.length) result.push(`… ${rows.length - result.length} more (narrow your query).`);
  return result.join("\n");
}

export function isInside(root: string, file: string): boolean {
  const name = relative(root, file);
  return !isAbsolute(name) && name !== ".." && !/^\.\.[/\\]/.test(name);
}

function locationText(root: string, uri: string, position: Position): string | undefined {
  try {
    const file = fileURLToPath(uri);
    const name = isInside(root, file) ? relative(root, file) : file;
    return `${name.replace(/[\r\n\t]/g, "?")}:${position.line + 1}:${position.character + 1}`;
  } catch { return undefined; }
}

export function renderLocations(root: string, raw: Location | LocationLink | (Location | LocationLink)[] | null, warning?: string): string {
  const rows = new Set<string>();
  for (const entry of raw ? Array.isArray(raw) ? raw : [raw] : []) {
    const loc = "targetUri" in entry
      ? locationText(root, entry.targetUri, entry.targetSelectionRange.start)
      : locationText(root, entry.uri, entry.range.start);
    if (loc) rows.add(loc);
  }
  const text = boundedList([...rows], "No locations found.");
  return warning ? clip(`${warning}\n${text}`, MAX_BYTES) : text;
}

export function renderHover(hover: Hover | null): string {
  const contents = hover?.contents;
  const parts = Array.isArray(contents) ? contents : contents ? [contents] : [];
  const text = parts.map(part => typeof part === "string" ? part : part.value).filter(Boolean).join("\n\n");
  return text ? clip(text, MAX_BYTES) : "No hover information found.";
}

export function readSymbols(result: (DocumentSymbol | SymbolInformation)[] | null, uri: string): SymbolRow[] {
  const rows: SymbolRow[] = [];
  // Traverse iteratively so a deeply nested document does not overflow the stack.
  type Entry = { symbol: DocumentSymbol | SymbolInformation; parent: string };
  const remaining: Entry[] = (result ?? []).map(symbol => ({ symbol, parent: "" })).reverse();
  while (remaining.length) {
    const { symbol, parent } = remaining.pop()!;
    if ("selectionRange" in symbol) {
      const name = parent ? `${parent}.${symbol.name}` : symbol.name;
      rows.push({ name, uri, position: symbol.selectionRange.start, selectable: true });
      for (let i = (symbol.children?.length ?? 0) - 1; i >= 0; i--) {
        remaining.push({ symbol: symbol.children![i], parent: name });
      }
    } else {
      const name = symbol.containerName ? `${symbol.containerName}.${symbol.name}` : symbol.name;
      rows.push({ name, uri: symbol.location.uri, position: symbol.location.range.start, selectable: false });
    }
  }
  return rows;
}

export function renderSymbols(root: string, rows: SymbolRow[]): string {
  return boundedList(rows.flatMap(row => {
    const loc = locationText(root, row.uri, row.position);
    return loc ? [`${loc}  ${row.name.replace(/[\r\n\t]/g, " ")}`] : [];
  }), "No document symbols found.");
}

export function selectPosition(root: string, uri: string, rows: SymbolRow[], symbol: string): Position {
  const matches = rows.filter(row => row.uri === uri &&
    (row.name === symbol || (!symbol.includes(".") && row.name.endsWith(`.${symbol}`))));
  if (!matches.length) throw new Error(`Symbol ${JSON.stringify(symbol)} was not found in the file. Use document_symbols or a position.`);
  if (matches.length > 1) throw new Error(`Symbol ${JSON.stringify(symbol)} is ambiguous; pass line and character.\n${renderSymbols(root, matches)}`);
  if (!matches[0].selectable) throw new Error("The server did not report a symbol selection range. Pass line and character.");
  return matches[0].position;
}
