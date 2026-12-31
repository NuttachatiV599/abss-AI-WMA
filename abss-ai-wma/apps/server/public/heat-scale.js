// The heatmap in numbers: what each view measures in a cell, the bands its colours stand for, and the summary beside it.
// No page and no 3D here, so the tests can read it.

export const NOTHING = '#dfe3ea';
const BLUE = ['#b6d5f8', '#84b9f3', '#338ced', '#1b64be', '#0e3d7e'];
const ORANGE = ['#fbd5b0', '#f6ab66', '#e67e22', '#b85510', '#7a3408'];
const TEAL = ['#bfe6e1', '#86cfc6', '#45aca1', '#1c7f76', '#0b514b'];

/** How full a cell is, 1 = full; null when its goods cannot be measured in its unit or by size. */
export function useOf(loc) {
  if (loc.occupancy === 'empty') return 0;
  if (loc.fill_share !== undefined) return loc.fill_share;
  return loc.occupancy === 'unknown' || !loc.capacity_qty ? null : loc.qty_in_capacity_uom / loc.capacity_qty;
}

const span = (from, to) => (from === to ? `${from}` : `${from}-${to}`);
/** Bands up to `most`, each a fixed number of times wider than the one before: a few cells take most of the picks. */
export function pickBands(most) {
  const bands = [];
  for (let i = 1, from = 1; i <= ORANGE.length && from <= most; i++) {
    const to = i === ORANGE.length ? most : Math.max(from, Math.floor(most ** (i / ORANGE.length) + 1e-9));
    bands.push({ from, to });
    from = to + 1;
  }
  // fewer bands than colours: keep the darkest for the most picked
  return bands.map((b, i) => ({ name: `${span(b.from, b.to)} ครั้ง`, color: ORANGE[ORANGE.length - bands.length + i], has: (v) => v >= b.from && v <= b.to }));
}

const USE_BANDS = [
  { name: 'ว่าง', color: NOTHING, has: (v) => v === 0 },
  ...[0, 25, 50, 75].map((from, i) => ({ name: `${from ? from + 1 : 1}-${from + 25}%`, color: BLUE[i + 1], has: (v) => v > from / 100 && (v <= (from + 25) / 100 || (from === 75 && v < 1.0001)) })),
  { name: 'เกินความจุ', color: '#c2372f', has: (v) => v >= 1.0001 },
];
const IDLE_DAYS = [0, 31, 61, 91, 181];
const IDLE_BANDS = IDLE_DAYS.map((from, i) => ({
  name: i === IDLE_DAYS.length - 1 ? `เกิน ${from - 1} วัน` : `${span(from, IDLE_DAYS[i + 1] - 1)} วัน`,
  color: TEAL[i], has: (v) => v >= from && v < (IDLE_DAYS[i + 1] ?? Infinity),
}));
export const LONG_IDLE = 90;

/** `of(loc, heat)`: the value of a cell, null = there is none. `blank`: what a cell without one is called. */
export const VIEWS = {
  use: { name: '% พื้นที่ใช้', of: useOf, bands: () => USE_BANDS, blank: 'วัดไม่ได้', say: (v) => `ใช้พื้นที่ ${percent(v)}%` },
  picks: { name: 'ความถี่หยิบ', of: (loc, heat) => heat.cells[loc.id]?.picks ?? 0, blank: '', say: (v, { days }) => `หยิบ ${v.toLocaleString('en')} ครั้ง ใน ${days} วัน`,
    bands: (values) => [{ name: 'ไม่ถูกหยิบ', color: NOTHING, has: (v) => v === 0 }, ...pickBands(Math.max(0, ...values))] },
  idle: { name: 'ของนิ่ง', of: (loc, heat) => heat.cells[loc.id]?.idle ?? null, bands: () => IDLE_BANDS, blank: 'ไม่มีของ', say: (v) => (v === 0 ? 'มีการเบิกหรือรับเข้าวันนี้' : `นิ่ง ${v.toLocaleString('en')} วัน`) },
};
/** Never "100" for a cell that is not quite full, nor "0" for one that is not empty. */
export const percent = (share) => { const v = share * 100; return v > 0 && v < 1 ? 1 : v > 99 && v < 100 ? 99 : Math.round(v); };

/** Every cell's value and band: { bands: [{ name, color, cells }], byCell: Map(id → { value, band }) }. Bands without a cell stay. */
export function paint(view, locations, heat) {
  const { of, bands: make, blank } = VIEWS[view];
  const values = locations.map((loc) => of(loc, heat));
  const bands = make(values.filter((v) => v !== null)).map((b) => ({ ...b, cells: 0 }));
  const none = { name: blank, color: NOTHING, none: true, cells: 0 };
  const byCell = new Map();
  locations.forEach((loc, i) => {
    const band = values[i] === null ? none : bands.find((b) => b.has(values[i]));
    band.cells++;
    byCell.set(loc.id, { value: values[i], band });
  });
  return { bands: none.cells ? [...bands, none] : bands, byCell };
}

/** Zone by zone, and the cells that stand out. */
export function summarise(view, locations, { byCell }) {
  const zones = new Map();
  for (const loc of locations) {
    const { value } = byCell.get(loc.id);
    const z = zones.get(loc.zone_code) ?? { zone: loc.zone_code, cells: 0, measured: 0, sum: 0, long: 0 };
    zones.set(loc.zone_code, z);
    z.cells++;
    if (value === null) continue;
    z.measured++;
    z.sum += view === 'use' ? Math.min(value, 1) : value;
    if (value > LONG_IDLE) z.long++;
  }
  const ranked = locations.map((loc) => ({ loc, value: byCell.get(loc.id).value })).filter((c) => c.value > 0)
    .sort((a, b) => b.value - a.value || (a.loc.code < b.loc.code ? -1 : 1));
  const total = ranked.reduce((sum, c) => sum + c.value, 0);
  let half = 0;
  for (let sum = 0; sum * 2 < total; half++) sum += ranked[half].value;
  return { zones: [...zones.values()].sort((a, b) => (a.zone < b.zone ? -1 : 1)), ranked, total, /** The fewest cells that make up half of the total. */ half };
}
