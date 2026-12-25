// The arithmetic of packing: what is still to be packed, how a pile is divided over boxes, and the code on a package's
// label. No page here. `goods`: [{ sku, qty, uom }] as picked; `packages`: [{ kind, weightKg, lines: [{ sku, qty }] }]; base units.

export const KIND_TH = { box: 'กล่อง', pallet: 'พาเลท', loose: 'ไม่ใส่กล่อง' };
export const MAX_PACKAGES = 500;
const round = (n) => Math.round(n * 1000) / 1000;

/** What of `sku` is in no package yet; below zero when more was packed than picked. */
export function leftOf(goods, packages, sku) {
  const packed = packages.flatMap((p) => p.lines).filter((l) => l.sku === sku).reduce((sum, l) => sum + Number(l.qty || 0), 0);
  return round((goods.find((g) => g.sku === sku)?.qty ?? 0) - packed);
}

export function putIn(pack, sku, qty) {
  const line = pack.lines.find((l) => l.sku === sku);
  if (line) line.qty = round(Number(line.qty) + qty); else pack.lines.push({ sku, qty });
}

/** Divides what is left of `sku` over new packages of `per` each; the last one takes the rest. Empty packages go away. */
export function divide(goods, packages, sku, per, kind) {
  const left = leftOf(goods, packages, sku);
  const kept = packages.filter((p) => p.lines.length > 0);
  const count = Math.ceil(round(left / per));
  if (!(per > 0) || left <= 0) throw new RangeError('ใส่จำนวนต่อชิ้น');
  if (kept.length + count > MAX_PACKAGES) throw new RangeError(`แบ่งแล้วได้ ${count.toLocaleString('en')} ชิ้น มากเกินไป ใส่จำนวนต่อชิ้นให้มากขึ้น`);
  return [...kept, ...Array.from({ length: count }, (_, i) => ({ kind, weightKg: '', lines: [{ sku, qty: Math.min(per, round(left - i * per)) }] }))];
}

/** What the goods in a package weigh by themselves, or null when a product's weight is not known. */
export function goodsWeight(goods, pack) {
  let total = 0;
  for (const l of pack.lines) {
    const each = goods.find((g) => g.sku === l.sku)?.weightKg;
    if (!each) return null;
    total += each * Number(l.qty || 0);
  }
  return total > 0 ? Math.round(total * 100) / 100 : null;
}

/** "กล่อง 2 · พาเลท 1" */
export function countKinds(packages) {
  return Object.entries(KIND_TH).map(([kind, name]) => [name, packages.filter((p) => p.kind === kind).length])
    .filter(([, n]) => n > 0).map(([name, n]) => `${name} ${n.toLocaleString('en')}`).join(' · ');
}

// The warehouse is part of the code: every warehouse has its own PICK-1.
export const packageCode = (warehouse, orderNo, packageNo) => `${warehouse}/PICK-${orderNo}/${packageNo}`;
