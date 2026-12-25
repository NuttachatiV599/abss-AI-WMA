// Walking a pick order or one zone of a pick round (rounds.js), the same on the 3D page and the phone page: ticks, amounts, and whether a scan is right.

const key = (plan) => `awm.picked.${plan.order?.id ?? `${plan.round.id}.${plan.zone}`}`;
const clock = (plan) => `${key(plan)}.since`;
const nameOf = (stop) => `${stop.locationId} ${stop.picks.map((p) => `${p.sku}/${p.lotNo}/${p.qty}`).join(' ')}`;

// What was ticked stays ticked on this device, also when the phone reloads the page. A stop whose goods changed is a new stop.
export function restoreTicks(plan) {
  let names = [];
  try { names = JSON.parse(localStorage.getItem(key(plan)) ?? '[]'); } catch { /* unreadable: nothing is ticked */ }
  for (const stop of plan.stops) stop.done = names.includes(nameOf(stop));
  // the clock starts when the walk is opened, and again while nothing has been picked: looking is not walking
  if (!plan.stops.some((s) => s.done) || !localStorage.getItem(clock(plan))) localStorage.setItem(clock(plan), String(Date.now()));
}
export const saveTicks = (plan) => localStorage.setItem(key(plan), JSON.stringify(plan.stops.filter((s) => s.done).map(nameOf)));
export const forgetTicks = (plan) => { for (const k of [key(plan), clock(plan)]) localStorage.removeItem(k); };
/** Whole seconds since the walk was opened, for the KPI page. */
export const secondsWalked = (plan) => Math.max(1, Math.round((Date.now() - Number(localStorage.getItem(clock(plan)))) / 1000));

/** In the unit the order asked for when it comes out whole: 20 CASE, not 240 PCS. `base` is then the same in base units. */
export function pickAmount(p) {
  const packs = p.qty / p.perOrderUom;
  return p.orderUom !== p.uom && Number.isInteger(packs)
    ? { qty: packs, uom: p.orderUom, base: { qty: p.qty, uom: p.uom } }
    : { qty: p.qty, uom: p.uom, base: null };
}

/** Is what was scanned right for stop `at`? `scanned` is { cell: { code } } or { product: { sku } }. */
export function checkScan(stops, at, scanned) {
  const here = stops[at];
  const sku = scanned.product?.sku;
  const isAt = (stop) => (sku ? stop.picks.some((p) => p.sku === sku) : stop.code === scanned.cell.code);
  const what = sku ?? `ช่อง ${scanned.cell.code}`;
  if (isAt(here)) return { ok: true, text: sku ? `ถูกสินค้า ${sku}` : `ถูกช่อง ${here.code}` };
  const other = stops.findIndex((s) => !s.done && isAt(s));
  const wanted = sku ? here.picks.map((p) => p.sku).join(', ') : here.code;
  return { ok: false, text: `${what} ${other < 0 ? 'ไม่อยู่ในรายการที่เหลือ' : `อยู่จุดที่ ${other + 1}`} · จุดนี้ต้อง${sku ? 'หยิบ' : 'ไปช่อง'} ${wanted}` };
}
