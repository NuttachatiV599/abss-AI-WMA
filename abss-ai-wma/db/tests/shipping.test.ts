// Integration test: packing and shipping through the API, as awm_app, all rolled back.
//   DATABASE_URL=… node --test db/tests/shipping.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, OTHER, addPeople, call, close, open, sql } from './api.ts';

let warehouseId: string, carrierId: string;
const OPERATOR = 'operator@test.local', MANAGER = 'manager@test.local';
const api = (method: string, path: string, body?: unknown, email = OPERATOR) => call(method, `/api/warehouses/${warehouseId}/${path}`, body, email);
const ok = async (method: string, path: string, body?: unknown, email = OPERATOR) => {
  const res = await api(method, path, body, email);
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
};
const refused = async (status: number, why: RegExp, method: string, path: string, body?: unknown, email = OPERATOR) => {
  const res = await api(method, path, body, email);
  assert.equal(res.status, status, JSON.stringify(res.body));
  assert.match(res.body.error, why);
};
const picked = async (lines: object[], refDoc?: string): Promise<{ id: string; no: number }> => {
  const order = await ok('POST', 'orders', { lines, refDoc });
  await ok('POST', `orders/${order.id}/pick`, { save: true, plan: (await ok('POST', `orders/${order.id}/pick`, {})).key });
  return order;
};
const box = (...lines: [string, number][]) => ({ kind: 'box', lines: lines.map(([sku, qty]) => ({ sku, qty })) });
const pack = async (id: string, recipient = 'ร้านหนึ่ง', packages = [box(['NAIL', 10])]) => ok('PUT', `packings/${id}`, { revision: 0, recipient, packages, done: true });
const noted = async (action: string) => (await sql('SELECT after FROM audit_log WHERE action = $1 ORDER BY id DESC LIMIT 1', [action]))[0]?.after;

before(async () => {
  await open();
  await addPeople([[MANAGER, 'manager', DEMO], [OPERATOR, 'operator', DEMO], ['viewer@test.local', 'viewer', DEMO], ['boss@test.local', 'manager', OTHER]]);
  [{ id: warehouseId }] = (await call('GET', '/api/warehouses')).body;
  const [a, b] = (await call('GET', `/api/warehouses/${warehouseId}/scene`)).body.locations.filter((l: any) => l.occupancy === 'empty' && l.zone_code === 'A').map((l: any) => l.code);
  await call('POST', '/api/products', { sku: 'NAIL', name: 'ตะปู', baseUom: 'PCS', weightKg: 0.5, packs: [{ uom: 'BOX', factor: 10 }] });
  await call('POST', '/api/products', { sku: 'GLUE', name: 'กาว', baseUom: 'PCS' });
  for (const [sku, qty, lotNo, toCode] of [['NAIL', 60, 'N1', a], ['NAIL', 400, 'N2', b], ['GLUE', 200, 'G1', b]]) {
    assert.equal((await call('POST', '/api/movements', { warehouseId, type: 'receive', sku, qty, uom: 'PCS', lotNo, toCode })).status, 200);
  }
  carrierId = (await call('POST', '/api/carriers', { name: 'ขนส่งทดสอบ', trackingUrl: 'https://track.example.com/?q={no}' })).body.id;
});
after(close);

test('an order waits to be packed once it is picked, with what the ledger says was taken', async () => {
  const waiting = await ok('POST', 'orders', { lines: [{ sku: 'GLUE', qty: 1 }] });
  const order = await picked([{ sku: 'NAIL', qty: 7, uom: 'BOX' }, { sku: 'GLUE', qty: 5 }], 'SO-1');
  const { toPack } = await ok('GET', 'shipping');
  assert.ok(!toPack.some((o: any) => o.id === waiting.id));
  const mine = toPack.find((o: any) => o.id === order.id);
  assert.deepEqual([mine.status, mine.revision, mine.packages], ['none', 0, []]);
  assert.deepEqual(mine.goods.map((g: any) => [g.sku, g.qty, g.uom, g.lots.map((l: any) => [l.lotNo, l.qty])]), [['NAIL', 70, 'PCS', [['N1', 60], ['N2', 10]]], ['GLUE', 5, 'PCS', [['G1', 5]]]]);
  await refused(404, /ยังหยิบไม่เสร็จ/, 'PUT', `packings/${waiting.id}`, { revision: 0, packages: [] });
});

test('packages never hold more than was picked, and the order is packed only when they hold all of it', async () => {
  const { id, no } = await picked([{ sku: 'NAIL', qty: 30 }, { sku: 'GLUE', qty: 5 }]);
  const url = `packings/${id}`;
  await refused(409, /NAIL หยิบมา 30 PCS แต่แพ็กเกินไป 1/, 'PUT', url, { revision: 0, packages: [box(['NAIL', 20]), box(['NAIL', 11])] });
  await refused(409, /OIL-1L ไม่อยู่ในใบเบิกนี้/, 'PUT', url, { revision: 0, packages: [box(['OIL-1L', 1])] });

  const half = await ok('PUT', url, { revision: 0, recipient: 'ห้างสอง', packages: [box(['NAIL', 20]), box()] });
  assert.deepEqual([half.status, half.revision, half.packages.length], ['open', 1, 2], 'work in between is kept, empty boxes too');
  await refused(409, /มีคนแก้การแพ็ก/, 'PUT', url, { revision: 0, packages: [] });
  await refused(409, /ชิ้นที่ 2 ยังว่าง/, 'PUT', url, { revision: 1, recipient: 'ห้างสอง', packages: [box(['NAIL', 20]), box()], done: true });
  await refused(409, /NAIL ยังไม่ได้แพ็กอีก 10 PCS/, 'PUT', url, { revision: 1, recipient: 'ห้างสอง', packages: [box(['NAIL', 20]), box(['GLUE', 5])], done: true });
  const all = [box(['NAIL', 20]), { ...box(['NAIL', 10], ['GLUE', 5]), kind: 'pallet', weightKg: 18.25 }];
  await refused(400, /ใส่ชื่อผู้รับ/, 'PUT', url, { revision: 1, packages: all, done: true });
  await refused(409, /ยังไม่ได้แพ็กเสร็จ/, 'POST', 'shipments', { orders: [{ id, revision: 1 }], carrierId });

  const done = await ok('PUT', url, { revision: 1, recipient: 'ห้างสอง', address: '1 ถนนหนึ่ง', phone: '02-000-0000', carrierId, packages: all, done: true });
  assert.deepEqual([done.status, done.carrier, done.sender.code], ['packed', 'ขนส่งทดสอบ', 'BKK1']);
  assert.deepEqual(done.packages.map((p: any) => [p.no, p.kind, p.weightKg, p.lines.map((l: any) => [l.sku, l.qty])]), [[1, 'box', null, [['NAIL', 20]]], [2, 'pallet', 18.25, [['GLUE', 5], ['NAIL', 10]]]]);
  assert.deepEqual(await noted('packed'), { no, recipient: 'ห้างสอง', packages: 2 });
  await refused(409, /แพ็กเสร็จแล้ว/, 'PUT', url, { revision: 2, packages: [] });
  assert.equal((await ok('GET', 'shipping')).recipients.find((r: any) => r.recipient === 'ห้างสอง').address, '1 ถนนหนึ่ง');

  const again = await ok('POST', `${url}/reopen`, { revision: 2 });
  assert.deepEqual([again.status, again.packages.length], ['open', 2]);
});

test('one truck takes several orders or none; its tracking number may come later; a manager can take it back', async () => {
  const one = await picked([{ sku: 'NAIL', qty: 10 }]), two = await picked([{ sku: 'NAIL', qty: 10 }]);
  await pack(one.id); await pack(two.id, 'ร้านสอง');
  const orders = [{ id: one.id, revision: 1 }, { id: two.id, revision: 1 }];
  await refused(400, /เลือกขนส่ง/, 'POST', 'shipments', { orders });
  await refused(409, /มีคนแก้การแพ็ก/, 'POST', 'shipments', { orders: [orders[0], { id: two.id, revision: 9 }], carrierId });
  assert.equal((await ok('GET', 'shipping')).packed.filter((o: any) => [one.id, two.id].includes(o.id)).length, 2, 'all or none');

  const ship = await ok('POST', 'shipments', { orders, carrierId, plate: '1กก 1234', driver: 'สมชาย', checked: 2 });
  assert.deepEqual(await noted('ship'), { no: ship.no, orders: [one.no, two.no], packages: 2, checked: 2 });
  await refused(409, /ส่งออกไปแล้ว/, 'POST', 'shipments', { orders, carrierId });
  await refused(409, /ส่งออกไปแล้ว/, 'POST', `packings/${one.id}/reopen`, { revision: 2 });

  await ok('PUT', `shipments/${ship.id}`, { revision: 1, carrierId, plate: '1กก 1234', trackingNo: 'TH123' });
  await refused(409, /มีคนแก้ SHIP/, 'PUT', `shipments/${ship.id}`, { revision: 1, carrierId });
  const seen = await ok('GET', `shipments/${ship.id}`);
  assert.deepEqual([seen.carrier, seen.trackingNo, seen.plate, seen.driver], ['ขนส่งทดสอบ', 'TH123', '1กก 1234', null]);
  assert.deepEqual(seen.orders.map((o: any) => [o.no, o.recipient, o.goods[0].lots.length > 0]), [[one.no, 'ร้านหนึ่ง', true], [two.no, 'ร้านสอง', true]]);
  const [listed] = (await ok('GET', 'shipping')).shipments;
  assert.deepEqual([listed.no, listed.orders.map((o: any) => o.packages)], [ship.no, [1, 1]]);

  await refused(403, /คุมงานจัดส่ง/, 'DELETE', `shipments/${ship.id}`);
  await ok('DELETE', `shipments/${ship.id}`, undefined, MANAGER);
  await refused(409, /ถูกยกเลิกแล้ว/, 'DELETE', `shipments/${ship.id}`, undefined, MANAGER);
  const after = await ok('GET', 'shipping');
  assert.ok(!after.shipments.some((s: any) => s.id === ship.id));
  const back = after.packed.filter((o: any) => [one.id, two.id].includes(o.id));
  assert.deepEqual(back.map((o: any) => o.packages.length), [1, 1], 'still packed');
  const next = await ok('POST', 'shipments', { orders: back.map((o: any) => ({ id: o.id, revision: o.revision })), carrierId });
  assert.equal(next.no, ship.no + 1, 'a number is never used again');
});

test('an order that no carrier takes leaves the list and can come back', async () => {
  const { id } = await picked([{ sku: 'GLUE', qty: 3 }]);
  await ok('POST', `packings/${id}/skip`, { revision: 0 });
  const list = await ok('GET', 'shipping');
  assert.deepEqual([list.toPack.some((o: any) => o.id === id), list.notShipped[0].id], [false, id]);
  await ok('POST', `packings/${id}/skip`, { revision: 1, skip: false });
  assert.ok((await ok('GET', 'shipping')).toPack.some((o: any) => o.id === id));
});

test('carriers are kept by a manager, per company; packing changes no stock', async () => {
  assert.equal((await call('POST', '/api/carriers', { name: 'ใหม่' }, OPERATOR)).status, 403);
  assert.equal((await call('POST', '/api/carriers', { name: 'ขนส่งทดสอบ' })).body.error, 'มีขนส่งชื่อนี้อยู่แล้ว');
  for (const trackingUrl of ['javascript:alert(1)//{no}', 'http://a.example/{no}', 'https://a.example/']) assert.equal((await call('POST', '/api/carriers', { name: 'ลิงก์', trackingUrl })).status, 400, trackingUrl);
  await call('PUT', `/api/carriers/${carrierId}`, { name: 'ขนส่งทดสอบ', active: false });
  assert.equal((await ok('GET', 'shipping')).carriers.find((c: any) => c.id === carrierId).active, false);
  const others = (await call('GET', '/api/carriers', undefined, 'boss@test.local')).body;
  assert.ok(!others.some((c: any) => c.id === carrierId));
  assert.equal((await api('GET', 'shipping', undefined, 'viewer@test.local')).status, 403);

  const count = async () => (await sql('SELECT count(*) AS n FROM stock_movements'))[0].n;
  const { id } = await picked([{ sku: 'NAIL', qty: 10 }]);
  const before = await count();
  await pack(id);
  assert.equal(await count(), before);
  assert.equal((await call('GET', `/api/warehouses/${warehouseId}/packings/${id}`, undefined, 'boss@test.local')).status, 404);
});
