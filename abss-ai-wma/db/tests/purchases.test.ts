// Integration test: purchase orders, deliveries and QC through the API, as awm_app, all rolled back.
//   DATABASE_URL=… node --test db/tests/purchases.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, OTHER, addPeople, call, close, open, sql } from './api.ts';

let warehouseId: string;
const OPERATOR = 'operator@test.local';
const purchases = (method: string, path = '', body?: unknown, email = 'manager@test.local') => call(method, `/api/warehouses/${warehouseId}/purchases${path}`, body, email);
const quality = (body: object, email?: string) => call('POST', `/api/warehouses/${warehouseId}/quality`, body, email);
const heldNow = async () => (await call('GET', `/api/warehouses/${warehouseId}/quality`, undefined, OPERATOR)).body;
const ok = (res: any) => { assert.equal(res.status, 200, JSON.stringify(res.body)); return res.body; };
const refused = (res: any, status: number, why: RegExp) => { assert.equal(res.status, status, JSON.stringify(res.body)); assert.match(res.body.error, why); };

const order = async (code: string, lines: object[], more: object = {}) => {
  const { id } = ok(await purchases('POST', '', { code, lines, ...more }));
  return ok(await purchases('GET', `/${id}`));
};
const receive = (id: string, rows: object[], more: object = {}) => purchases('POST', `/${id}/receive`, { rows, ...more }, OPERATOR);
const save = async (id: string, rows: object[], more: object = {}) => receive(id, rows, { ...more, save: true, plan: ok(await receive(id, rows, more)).key });
const stock = async (sku: string) => (await sql(
  `SELECT l.code, i.stock_status AS s, i.qty FROM inventory i JOIN products p ON p.id = i.product_id JOIN locations l ON l.id = i.location_id WHERE p.sku = $1 ORDER BY l.code, s`, [sku])).map((r) => `${r.code} ${r.s} ${r.qty}`);
const tin = { lotNo: 'T1', expiryDate: '2090-01-31' };

// Floor cells hold 100 CAN; after these picks only F1-02-02 and F1-03-01 hold anything.
before(async () => {
  await open();
  await addPeople([['manager@test.local', 'manager', DEMO], [OPERATOR, 'operator', DEMO], ['viewer@test.local', 'viewer', DEMO], ['boss@test.local', 'manager', OTHER]]);
  [{ id: warehouseId }] = (await call('GET', '/api/warehouses')).body;
  for (const [fromCode, qty, lotNo] of [['F1-01-01', 100, 'L2611-01'], ['F1-01-02', 100, 'L2611-01'], ['F1-01-03', 63, 'L2611-02'],
    ['F1-02-01', 100, 'L2612-01'], ['F1-02-03', 63, 'L2612-01'], ['F1-03-02', 80, 'L2612-02']]) {
    ok(await call('POST', '/api/movements', { warehouseId, type: 'pick', sku: 'PIP-18L', qty, uom: 'CAN', fromCode, lotNo }));
  }
  ok(await call('POST', '/api/products', { sku: 'TIN', name: 'ปี๊บเปล่า', baseUom: 'CAN', lotControl: true, expiryControl: true, packs: [{ uom: 'STACK', factor: 25 }] }));
  ok(await call('POST', '/api/products', { sku: 'LID', name: 'ฝา', baseUom: 'CAN' }));
});
after(close);

test('a delivery is planned, changes nothing, and is then saved as it was seen', async () => {
  const po = await order('PO-1', [{ sku: 'tin', qty: 6, uom: 'STACK' }, { sku: 'LID', qty: 40 }], { supplier: 'โรงงาน ก', expectedDate: '2020-01-05' });
  assert.deepEqual([po.late, po.lines[0].ordered, po.lines[0].arrived], [true, 150, 0]);
  const [t, l] = po.lines;
  const rows = [
    { lineId: t.id, qty: 90, uom: 'CAN', ...tin }, { lineId: t.id, qty: 10, uom: 'CAN', ...tin, condition: 'damaged' }, { lineId: l.id, qty: 40, condition: 'qc_pending' },
  ];
  const plan = ok(await receive(po.id, rows));
  assert.deepEqual(plan.rows.map((r: any) => [r.sku, r.condition, ...r.cells.map((c: any) => `${c.code} ${c.qty}`)]),
    [['TIN', 'good', 'F1-01-01 90'], ['TIN', 'damaged', 'F1-01-02 10'], ['LID', 'qc_pending', 'F1-01-03 40']], 'every kind of goods in a cell of its own');
  assert.equal(plan.complete, false);
  assert.deepEqual([await stock('TIN'), (await sql('SELECT 1 FROM purchase_receipts')).length], [[], 0], 'a plan leaves nothing behind');

  ok(await receive(po.id, rows, { save: true, plan: plan.key, refDoc: 'DN-77' }));
  assert.deepEqual(await stock('TIN'), ['F1-01-01 good 90', 'F1-01-02 damaged 10']);
  refused(await receive(po.id, rows, { save: true, plan: plan.key }), 409, /เกินใบสั่งซื้อ/);

  const now = ok(await purchases('GET', `/${po.id}`, undefined, OPERATOR));
  assert.deepEqual([now.status, ...now.lines.map((x: any) => [x.arrived, x.good, x.inspect, x.damaged])], ['open', [100, 90, 0, 10], [40, 0, 40, 0]]);
  assert.deepEqual([now.receipts.length, now.receipts[0].refDoc, now.receipts[0].receivedBy, now.receipts[0].goods.length], [1, 'DN-77', OPERATOR, 3]);
  assert.equal((await sql("SELECT count(*)::int AS n FROM stock_movements WHERE ref_doc = 'PO-1' AND movement_type = 'receive'"))[0].n, 3);
});

test('pressing twice receives once, even when there is room on the order', async () => {
  const [po] = (await purchases('GET')).body.open;
  const rows = [{ lineId: po.lines[0].id, qty: 1, uom: 'STACK', ...tin }];
  const { key } = ok(await receive(po.id, rows));
  ok(await receive(po.id, rows, { save: true, plan: key }));
  const again = await receive(po.id, rows, { save: true, plan: key });
  refused(again, 409, /เปลี่ยนไป/);
  assert.ok(again.body.details.key);
});

test('the delivery that brings the last goods closes the order', async () => {
  const [po] = (await purchases('GET')).body.open;
  const rows = [{ lineId: po.lines[0].id, qty: 1, ...tin }];
  assert.equal(ok(await receive(po.id, rows)).complete, true);
  ok(await save(po.id, rows));
  assert.equal((await purchases('GET')).body.closed[0].status, 'received');
  refused(await receive(po.id, rows), 409, /รับครบแล้ว/);
});

test('only good stock is picked, until QC says otherwise', async () => {
  const want = (sku: string, qty: number) => call('POST', `/api/warehouses/${warehouseId}/pick`, { sku, qty }, OPERATOR);
  refused(await want('LID', 1), 409, /สต็อกไม่พอ/);
  const { held } = await heldNow();
  assert.deepEqual(held.map((h: any) => [h.sku, h.condition, h.qty, h.refDoc, h.supplier]).sort(), [['LID', 'qc_pending', 40, 'PO-1', 'โรงงาน ก'], ['TIN', 'damaged', 10, 'PO-1', 'โรงงาน ก']]);
  const lid = held.find((h: any) => h.sku === 'LID');
  await sql("UPDATE inventory SET received_at = '2026-01-02T03:00Z' WHERE id = $1", [lid.id]);

  const pass = { balanceId: lid.id, version: lid.version, qty: 30, condition: 'good', note: 'สุ่มตรวจ 5 ใบ' };
  assert.equal((await quality(pass, OPERATOR)).status, 403);
  refused(await quality({ ...pass, qty: 41 }), 409, /40/);
  assert.equal(ok(await quality(pass)).left, 10);
  refused(await quality(pass), 409, /เปลี่ยนไป/);
  assert.deepEqual(await stock('LID'), ['F1-01-03 good 30', 'F1-01-03 qc_pending 10']);
  assert.equal(ok(await want('LID', 30)).lines[0].receivedDate, '2026-01-02', 'inspection does not make goods younger');
  refused(await want('LID', 31), 409, /30 จาก 31/);
  const [last] = (await heldNow()).recent;
  assert.deepEqual([last.sku, last.qty, last.from, last.to, last.note, last.actor], ['LID', 30, 'qc_pending', 'good', 'สุ่มตรวจ 5 ใบ', 'manager@test.local']);
});

test('a decision can take the goods to another cell, if they fit', async () => {
  const lid = (await heldNow()).held.find((h: any) => h.sku === 'LID');
  const fail = { balanceId: lid.id, version: lid.version, qty: 10, condition: 'damaged' };
  refused(await quality({ ...fail, toCode: 'NOPE' }), 400, /ไม่พบ Location/);
  refused(await quality({ ...fail, toCode: 'F1-03-01' }), 409, /รับได้อีก 0/);
  refused(await quality({ ...fail, condition: 'qc_pending' }), 400, /เหมือนเดิม/);
  ok(await quality({ ...fail, toCode: 'f1-03-03' }));
  assert.deepEqual(await stock('LID'), ['F1-01-03 good 30', 'F1-03-03 damaged 10']);
  const cell = ok(await call('GET', `/api/locations/${(await sql("SELECT id FROM locations WHERE code = 'F1-03-03'"))[0].id}`));
  assert.deepEqual([cell.stock[0].stock_status, cell.history[0].from_status, cell.history[0].to_status], ['damaged', 'qc_pending', 'damaged']);
  // back to the supplier
  ok(await call('POST', `/api/warehouses/${warehouseId}/adjust`, { balanceId: cell.stock[0].id, version: cell.stock[0].version, qty: 0, reason: 'returned' }));
  assert.deepEqual(await stock('LID'), ['F1-01-03 good 30']);
});

test('good stock found damaged leaves picking', async () => {
  const [b] = await sql("SELECT i.id, i.row_version AS version FROM inventory i JOIN products p ON p.id = i.product_id WHERE p.sku = 'LID'");
  ok(await quality({ balanceId: b.id, version: b.version, qty: 30, condition: 'qc_pending' }));
  assert.deepEqual(await stock('LID'), ['F1-01-03 qc_pending 30']);
});

test('an order that needs inspection takes nothing in as good, and a QC zone is used first', async () => {
  const po = await order('PO-2', [{ sku: 'LID', qty: 20 }], { inspect: true });
  const [{ id: lineId }] = po.lines;
  refused(await receive(po.id, [{ lineId, qty: 5, condition: 'good' }]), 409, /ตรวจ QC ก่อน/);
  await sql("UPDATE zones SET zone_type = 'qc_hold' WHERE code = 'A'");
  await sql("UPDATE locations SET capacity_uom = 'CAN', capacity_qty = 50 WHERE code = 'A-01-10-05'");
  await sql("DELETE FROM inventory WHERE location_id = (SELECT id FROM locations WHERE code = 'A-01-10-05')");
  const plan = ok(await receive(po.id, [{ lineId, qty: 5 }], { avoid: [(await sql("SELECT id FROM locations WHERE code = 'F1-01-03'"))[0].id] }));
  assert.deepEqual([plan.rows[0].condition, plan.rows[0].cells[0].code], ['qc_pending', 'A-01-10-05']);
  const good = ok(await call('POST', `/api/warehouses/${warehouseId}/putaway`, { sku: 'LID', qty: 5 }, OPERATOR));
  assert.doesNotMatch(good.lines[0].code, /^A-/, 'good goods stay out of it');
  await sql("UPDATE zones SET zone_type = 'storage' WHERE code = 'A'");
});

test('a named cell, its room, and its expiry date', async () => {
  const po = await order('PO-3', [{ sku: 'TIN', qty: 300 }]);
  const row = { lineId: po.lines[0].id, qty: 20, lotNo: 'T5', expiryDate: '2090-05-01', toCode: 'f1-03-03' };
  const plan = ok(await receive(po.id, [row]));
  assert.deepEqual(plan.rows[0].cells.map((c: any) => [c.code, c.qty]), [['F1-03-03', 20]]);
  ok(await save(po.id, [row]));
  refused(await receive(po.id, [{ ...row, qty: 81 }]), 409, /^TIN Lot T5: F1-03-03 รับได้อีก 80/);
  refused(await receive(po.id, [{ ...row, expiryDate: '2091-05-01' }]), 409, /วันหมดอายุอื่น/);
  refused(await receive(po.id, [{ ...row, toCode: 'F1-99-99' }]), 400, /ไม่พบ Location/);
  refused(await receive(po.id, [{ ...row, lotNo: '' }]), 400, /คุม Lot/);
  refused(await receive(po.id, [{ ...row, qty: 281 }]), 409, /ค้างรับ 280 CAN/);
  refused(await receive(po.id, [{ ...row, qty: 200 }, { ...row, qty: 81, lotNo: 'T6' }]), 409, /รับได้อีก|ค้างรับ/);
  refused(await receive(po.id, []), 400, /อย่างน้อย 1/);
  refused(await receive(po.id, [{ ...row, lineId: warehouseId }]), 400, /ไม่อยู่ในใบสั่งซื้อ/);
});

test('editing never goes below what arrived; the rest can be given up', async () => {
  const po = (await purchases('GET')).body.open.find((o: any) => o.code === 'PO-3');
  const edit = (lines: object[], revision = po.revision) => purchases('PUT', `/${po.id}`, { code: 'PO-3', revision, lines });
  refused(await edit([{ sku: 'TIN', qty: 19 }]), 409, /ลดต่ำกว่านี้ไม่ได้/);
  refused(await edit([{ sku: 'LID', qty: 19 }]), 409, /เอาออกหรือเปลี่ยนหน่วยไม่ได้/);
  refused(await edit([{ sku: 'TIN', qty: 50 }], 1), 409, /โหลดใหม่/);
  ok(await edit([{ sku: 'LID', qty: 5 }, { sku: 'TIN', qty: 50 }]));
  const now = ok(await purchases('GET', `/${po.id}`));
  assert.deepEqual(now.lines.map((l: any) => [l.sku, l.ordered, l.arrived]), [['LID', 5, 0], ['TIN', 50, 20]]);
  refused(await purchases('DELETE', `/${po.id}`), 409, /ปิดยอดค้าง/);
  refused(await purchases('POST', `/${po.id}/close`, { revision: 1 }), 409, /โหลดใหม่/);
  ok(await purchases('POST', `/${po.id}/close`, { revision: now.revision }));
  refused(await receive(po.id, [{ lineId: now.lines[1].id, qty: 1, ...tin }]), 409, /ปิดยอดค้างไปแล้ว/);

  const last = await order('PO-4', [{ sku: 'LID', qty: 9 }]);
  ok(await save(last.id, [{ lineId: last.lines[0].id, qty: 4 }]));
  ok(await purchases('PUT', `/${last.id}`, { code: 'PO-4', revision: 2, lines: [{ sku: 'LID', qty: 4 }] }));
  assert.equal(ok(await purchases('GET', `/${last.id}`)).status, 'received', 'nothing is left to come');
});

test('numbers, companies and roles', async () => {
  refused(await purchases('POST', '', { code: 'po-1', lines: [{ sku: 'LID', qty: 1 }] }), 409, /เลขนี้อยู่แล้ว/);
  refused(await purchases('POST', '', { code: '', lines: [{ sku: 'LID', qty: 1 }] }), 400, /เลขที่ใบสั่งซื้อ/);
  refused(await purchases('POST', '', { code: 'X', lines: [{ sku: 'NOPE', qty: 1 }] }), 400, /รายการที่ 1 \(NOPE\)/);
  const po = await order('PO-9', [{ sku: 'LID', qty: 1 }]);
  ok(await purchases('DELETE', `/${po.id}`));
  await order('PO-9', [{ sku: 'LID', qty: 1 }]);
  assert.equal((await purchases('POST', '', { code: 'Y', lines: [{ sku: 'LID', qty: 1 }] }, OPERATOR)).status, 403);
  assert.equal((await purchases('GET', '', undefined, 'viewer@test.local')).status, 403);
  assert.equal((await purchases('GET', `/${po.id}`, undefined, 'boss@test.local')).status, 404);
  assert.deepEqual((await purchases('GET', '', undefined, 'boss@test.local')).body, { open: [], closed: [] });
  const fresh = ok(await call('POST', '/api/products', { sku: 'ORDERED', name: 'x', baseUom: 'PCS' }));
  await order('PO-10', [{ sku: 'ORDERED', qty: 1 }]);
  assert.equal((await call('DELETE', `/api/products/${fresh.id}`)).status, 409);
});
