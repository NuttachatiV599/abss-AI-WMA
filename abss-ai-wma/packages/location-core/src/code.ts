// Location codes: human-readable, printed on labels, scanned on the floor.
//
//   {ZONE}-{ROW}-{BAY}-{LEVEL}   A-01-02-01    selective rack (default)
//   {ZONE}-{ROW}-{BAY}           F1-02-03      floor block stack (stack layers are stock data, not locations)
//   …-{POS}                      B-03-01-02-04 appended when a cell holds more than one position
//   …-{SUB}                      F1-02-03-A    a cell split on site
//
// {LEVEL:alpha} prints levels as A, B, C … for sites that label levels with letters.

export interface CodeParts {
  zone: string;
  row: number;
  bay: number;
  level?: number;
  pos?: number;
  sub?: string;
}

export const RACK_PATTERN = '{ZONE}-{ROW}-{BAY}-{LEVEL}';
export const FLOOR_PATTERN = '{ZONE}-{ROW}-{BAY}';

const ZONE_RE = /^[A-HJ-NP-Z][A-HJ-NP-Z0-9]?$/; // no I or O: they read as 1 and 0
const SUB_RE = /^[A-Z]$/;
const TOKEN_RE = /\{(ZONE|ROW|BAY|LEVEL|LEVEL:alpha|POS)\}/g;
const MAX_ALPHA_LEVEL = 20;

export function isValidZone(zone: string): boolean {
  return ZONE_RE.test(zone);
}

/** The pattern a cell really uses: {POS} is added when the cell holds several positions. */
export function patternFor(pattern: string, positions: number): string {
  return positions > 1 && !pattern.includes('{POS}') ? `${pattern}-{POS}` : pattern;
}

export function formatCode(pattern: string, parts: CodeParts): string {
  if (!isValidZone(parts.zone)) throw new RangeError(`invalid zone "${parts.zone}"`);
  const code = pattern.replace(TOKEN_RE, (_, token: string) => {
    switch (token) {
      case 'ZONE': return parts.zone;
      case 'ROW': return two(parts.row, 'row');
      case 'BAY': return two(parts.bay, 'bay');
      case 'LEVEL': return two(required(parts.level, 'level'), 'level');
      case 'LEVEL:alpha': return alpha(required(parts.level, 'level'));
      case 'POS': return two(required(parts.pos, 'pos'), 'pos');
      default: throw new Error(`unknown token ${token}`);
    }
  });
  if (parts.sub === undefined) return code;
  if (!SUB_RE.test(parts.sub)) throw new RangeError(`invalid sub code "${parts.sub}"`);
  return `${code}-${parts.sub}`;
}

/** Reads a code back into its parts, using the pattern it was made with. Returns null when it does not fit. */
export function parseCode(pattern: string, code: string): CodeParts | null {
  const order: string[] = [];
  let source = '';
  let last = 0;
  for (const m of pattern.matchAll(TOKEN_RE)) {
    source += escape(pattern.slice(last, m.index));
    order.push(m[1]);
    source += m[1] === 'ZONE' ? '([A-HJ-NP-Z][A-HJ-NP-Z0-9]?)' : m[1] === 'LEVEL:alpha' ? '([A-T])' : '(\\d{2})';
    last = m.index + m[0].length;
  }
  source += escape(pattern.slice(last));
  const match = new RegExp(`^${source}(?:-([A-Z]))?$`).exec(code.trim().toUpperCase());
  if (!match) return null;

  const parts: CodeParts = { zone: '', row: 0, bay: 0 };
  order.forEach((token, i) => {
    const value = match[i + 1];
    if (token === 'ZONE') parts.zone = value;
    else if (token === 'ROW') parts.row = Number(value);
    else if (token === 'BAY') parts.bay = Number(value);
    else if (token === 'LEVEL') parts.level = Number(value);
    else if (token === 'LEVEL:alpha') parts.level = value.charCodeAt(0) - 64;
    else if (token === 'POS') parts.pos = Number(value);
  });
  const sub = match[order.length + 1];
  if (sub) parts.sub = sub;

  const numbers = [parts.row, parts.bay, parts.level, parts.pos].filter((n) => n !== undefined);
  return numbers.every((n) => n >= 1 && n <= 99) ? parts : null;
}

/** Sort order that walks a warehouse the way people read it: zone, row, bay, level, position, sub. */
export function compareParts(a: CodeParts, b: CodeParts): number {
  return a.zone.localeCompare(b.zone)
    || a.row - b.row
    || a.bay - b.bay
    || (a.level ?? 0) - (b.level ?? 0)
    || (a.pos ?? 0) - (b.pos ?? 0)
    || (a.sub ?? '').localeCompare(b.sub ?? '');
}

function two(n: number, name: string): string {
  if (!Number.isInteger(n) || n < 1 || n > 99) throw new RangeError(`${name} must be 1–99, got ${n}`);
  return String(n).padStart(2, '0');
}

function alpha(level: number): string {
  if (!Number.isInteger(level) || level < 1 || level > MAX_ALPHA_LEVEL) {
    throw new RangeError(`level must be 1–${MAX_ALPHA_LEVEL} for letters, got ${level}`);
  }
  return String.fromCharCode(64 + level);
}

function required(n: number | undefined, name: string): number {
  if (n === undefined) throw new RangeError(`pattern needs ${name}`);
  return n;
}

function escape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
