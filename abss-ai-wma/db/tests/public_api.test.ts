// Integration test: /api/v1 as an outside system calls it, and the keys it signs in with; all rolled back.
//   DATABASE_URL=… node --test db/tests/public_api.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, OTHER, addPeople, call, callWithKey, close, open, routes, sql } from './api.ts';

const ADMIN = 'admin@test.local', OPERATOR = 'operator@test.local';
const ALL = ['view', 'products', 'orders', 'purchases'];
let key: string, W: string, warehouseId: string, cell: string;
const ok = (res: any) => { assert.equal(res.status, 200, JSON.stringify(res.body)); return res.body; };
const refused = (res: any, status: number, why: RegExp) => { assert.equal(res.status, status, JSON.stringify(res.body)); assert.match(res.body.error, why); };
const makeKey = async (name: string, rights = ALL, email = ADMIN) => ok(await call('POST', '/api/keys', { name, rights }, email)) as { id: string; key: string };
const v1 = (method: string, path: string, body?: unknown) => callWithKey(key, method, path, body);
const inside = async (method: string, path: string, body?: unknown, email = OPERATOR) => ok(await call(method, `/api/warehouses/${warehouseId}/${path}`, body, email));
const stockOf = async (sku: string) => { const { onHand, held, reserved, waiting, available } = ok(await v1('GET', `${W}/stock?sku=${sku}`)).stock[0]; return { onHand, held, reserved, waiting, available }; };
const orderCount = async () => Number((await sql('SELECT count(*) AS n FROM pick_orders'))[0].n);
const idOf = async (ref: string) => (await sql('SELECT id FROM pick_orders WHERE ref_doc = $1 AND rest_of IS NULL', [ref]))[0].id;

before(async () => {
  await open();
  await addPeople([[ADMIN, 'admin', DEMO], ['manager@test.local', 'manager', DEMO], [OPERATOR, 'operator', DEMO], ['boss@test.local', 'admin', OTHER]]);
  const [w] = (await call('GET', '/api/warehouses')).body;
  warehouseId = w.id;
  W = `/warehouses/${w.code.toLowerCase()}`;
  key = (await makeKey('ร้านออนไลน์')).key;
  ok(await v1('POST', '/products', { products: [
    { sku: 'nail', name: 'ตะปู', baseUom: 'PCS', weightKg: 0.5, packs: [{ uom: 'BOX', factor: 10, barcode: '8850000000011' }] }, { sku: 'GLUE', name: 'กาว', baseUom: 'PCS' }] }));
  const [a, b, c] = (await inside('GET', 'scene')).locations.filter((l: any) => l.occupancy === 'empty' && l.zone_code === 'A').map((l: any) => l.code);
  cell = c;
  for (const [sku, qty, lotNo, toCode] of [['NAIL', 60, 'N1', a], ['NAIL', 40, 'N2', b], ['GLUE', 20, 'G1', b]]) {
    ok(await call('POST', '/api/movements', { warehouseId, type: 'receive', sku, qty, uom: 'PCS', lotNo, toCode }, OPERATOR));
  }
});
after(close);

// ───────────────────────────── keys ─────────────────────────────

test('a key is shown once, kept only as a hash, and made and revoked by admins alone', async () => {
  const made = await makeKey('บัญชี', ['view']);
  assert.match(made.key, /^awm_[\w-]{43}$/);
  const [listed] = ok(await call('GET', '/api/keys', undefined, ADMIN)).filter((k: any) => k.id === made.id);
  assert.deepEqual([listed.name, listed.hint, listed.rights, listed.createdBy, listed.lastUsedAt], ['บัญชี', made.key.slice(0, 9), ['view'], ADMIN, null]);
  const [row] = await sql('SELECT to_jsonb(k)::text AS all FROM api_keys k WHERE id = $1', [made.id]);
  const [log] = await sql("SELECT coalesce(after::text, '') AS all FROM audit_log WHERE entity_id = $1", [made.id]);
  assert.ok(!row.all.includes(made.key) && !log.all.includes(made.key));

  refused(await call('POST', '/api/keys', { name: 'x', rights: ['view'] }), 403, /ไม่มีสิทธิ์/);
  refused(await call('POST', '/api/keys', { name: ' บัญชี', rights: ['view'] }, ADMIN), 409, /คีย์ชื่อนี้/);
  refused(await call('POST', '/api/keys', { name: 'x', rights: [] }, ADMIN), 400, /เลือกสิทธิ์/);
  refused(await call('POST', '/api/keys', { name: 'x', rights: ['people'] }, ADMIN), 400, /ให้ระบบภายนอกไม่ได้/);
  assert.equal((await call('DELETE', `/api/keys/${made.id}`, undefined, 'boss@test.local')).status, 404, 'another company cannot touch it');

  assert.equal(ok(await callWithKey(made.key, 'GET', '')).key, 'บัญชี');
  ok(await call('DELETE', `/api/keys/${made.id}`, undefined, ADMIN));
  refused(await callWithKey(made.key, 'GET', ''), 401, /คีย์ไม่ถูกต้อง/);
  await makeKey('บัญชี', ['view']); // the name is free again
});

test('every route but health and the description wants a key, and its right', async () => {
  const none = await makeKey('ดูอย่างเดียว', ['view']);
  const names: Record<string, string> = { ':warehouse': 'NONE', ':ref': 'x', ':code': 'x' };
  const mine = routes.filter((r) => / \/api\/v1(\/|$)/.test(r));
  assert.ok(mine.length > 15);
  for (const route of mine) {
    const [method, path] = route.split(' ');
    const at = path.replace('/api/v1', '').replace(/:\w+/g, (p) => names[p]);
    const free = /\/(health|openapi\.json)$/.test(at);
    for (const wrong of [null, 'awm_short', `awm_${'x'.repeat(43)}`]) assert.equal((await callWithKey(wrong, method, at, method === 'GET' ? undefined : {})).status, free ? 200 : 401, route);
    const writes = /orders|purchases|rfid/.test(at) || /^POST \/api\/v1\/(products|files)$/.test(route);
    assert.equal((await callWithKey(none.key, method, at, method === 'GET' ? undefined : {})).status === 403, writes, route);
  }
});

test('the description names every route, and only those', async () => {
  const { paths } = ok(await callWithKey(null, 'GET', '/openapi.json'));
  const described = Object.entries(paths).flatMap(([path, ops]) => Object.keys(ops as object).map((m) => `${m.toUpperCase()} ${path.replace(/\{(\w+)\}/g, ':$1')}`));
  assert.deepEqual(described.sort(), routes.filter((r) => / \/api\/v1(\/|$)/.test(r)).sort());
});

test('a key opens nothing of the pages, and sees only its own company', async () => {
  const other = await makeKey('อื่น', ALL, 'boss@test.local');
  assert.deepEqual(ok(await callWithKey(other.key, 'GET', '/products')).products.filter((p: any) => ['NAIL', 'GLUE'].includes(p.sku)), []);
  assert.equal((await callWithKey(other.key, 'GET', `${W}/stock`)).status, 404);
  assert.deepEqual(ok(await callWithKey(other.key, 'GET', '/movements')).movements, []);
  // even inside the database: with a key there is no person, so nothing an admin may do
  await sql("SELECT set_config('app.user_id', '', true), set_config('app.tenant_id', $1, true)", [DEMO]);
  for (const text of ['SELECT * FROM company_api_keys()', "SELECT create_api_key('x', 'x', sha256('x'), '{view}')", 'SELECT * FROM api_keys']) {
    await sql('SAVEPOINT s');
    await sql('SET LOCAL ROLE awm_app');
    await assert.rejects(sql(text), /admin role required|permission denied/, text);
    await sql('ROLLBACK TO SAVEPOINT s');
  }
});

// ───────────────────────────── products and stock ─────────────────────────────

test('products are added and changed by SKU, all or nothing, page by page', async () => {
  assert.deepEqual(ok(await v1('POST', '/products', { products: [{ sku: 'NAIL', category: 'ช่าง' }, { sku: 'GLUE' }, { sku: 'TAPE', name: 'เทป', baseUom: 'PCS', expiryControl: true }] })).products,
    [{ sku: 'NAIL', result: 'updated' }, { sku: 'GLUE', result: 'unchanged' }, { sku: 'TAPE', result: 'created' }]);
  const bad = await v1('POST', '/products', { products: [{ sku: 'NEW1', name: 'ใหม่', baseUom: 'PCS' }, { sku: 'NEW2' }] });
  assert.deepEqual([bad.status, bad.body.details.map((d: any) => d.row)], [409, [2]]);
  refused(await v1('POST', '/products', '{oops'), 400, /JSON/);
  refused(await v1('POST', '/products', { products: [null] }), 409, /1 แถว/);

  const seen: any[] = [];
  let next: string | null = '';
  do { const page: any = ok(await v1('GET', `/products?limit=2&after=${encodeURIComponent(next!)}`)); seen.push(...page.products); next = page.next; } while (next);
  assert.equal(new Set(seen.map((p) => p.sku)).size, seen.length);
  const nail = seen.find((p) => p.sku === 'NAIL');
  assert.deepEqual([nail.name, nail.category, nail.weightKg, nail.packs], ['ตะปู', 'ช่าง', 0.5, [{ uom: 'BOX', factor: 10, barcode: '8850000000011' }]]);
  assert.ok(!seen.some((p) => p.sku === 'NEW1'));
  refused(await v1('GET', '/products?limit=0'), 400, /limit/);
});

test('available leaves out what is promised, reserved or held', async () => {
  assert.deepEqual(await stockOf('NAIL'), { onHand: 100, held: 0, reserved: 0, waiting: 0, available: 100 });
  assert.deepEqual(await stockOf('TAPE'), { onHand: 0, held: 0, reserved: 0, waiting: 0, available: 0 });
  ok(await v1('POST', `${W}/orders`, { ref: 'ST-1', lines: [{ sku: 'NAIL', qty: 3, uom: 'BOX' }] }));
  assert.deepEqual(await stockOf('NAIL'), { onHand: 100, held: 0, reserved: 0, waiting: 30, available: 70 });
  const orderIds = [await idOf('ST-1')];
  const { key: plan } = await inside('POST', 'rounds', { orderIds });
  await inside('POST', 'rounds', { orderIds, save: true, plan });
  assert.deepEqual(await stockOf('NAIL'), { onHand: 100, held: 0, reserved: 30, waiting: 0, available: 70 });
  assert.equal(ok(await v1('GET', `${W}/orders/ST-1`)).status, 'picking');
  refused(await v1('DELETE', `${W}/orders/ST-1`), 409, /อยู่ในรอบหยิบ/);
  const [round] = await sql("SELECT id FROM pick_rounds WHERE status = 'open'");
  await inside('DELETE', `rounds/${round.id}`);
  const [balance] = await sql("SELECT i.id FROM inventory i JOIN products p ON p.id = i.product_id WHERE p.sku = 'NAIL' AND i.lot_no = 'N1'");
  await sql("UPDATE inventory SET expiry_date = '2020-01-01' WHERE id = $1", [balance.id]);
  assert.deepEqual(await stockOf('NAIL'), { onHand: 100, held: 60, reserved: 0, waiting: 30, available: 10 });
  await sql('UPDATE inventory SET expiry_date = NULL WHERE id = $1', [balance.id]);
  assert.equal(ok(await v1('DELETE', `${W}/orders/ST-1`)).status, 'cancelled');
  ok(await v1('POST', `${W}/orders`, { ref: 'ST-2', lines: [{ sku: 'GLUE', qty: 500 }] }));
  assert.equal((await stockOf('GLUE')).available, 0, 'never below zero');
  ok(await v1('DELETE', `${W}/orders/ST-2`));
});

// ───────────────────────────── orders ─────────────────────────────

const SO = { ref: 'IV68/0001', note: 'ด่วน', shipTo: { name: 'ร้านหนึ่ง', address: 'กรุงเทพ', phone: '02' }, lines: [{ sku: 'nail', qty: 1, uom: 'BOX' }, { sku: 'GLUE', qty: 5 }] };
const at = `/orders/${encodeURIComponent(SO.ref)}`;

test('the same document twice is one order; another one under its number is refused', async () => {
  const before = await orderCount();
  const first = ok(await v1('POST', `${W}/orders`, SO));
  assert.deepEqual([first.ref, first.status, first.shipTo, first.lines.length, first.parts.length], [SO.ref, 'open', SO.shipTo, 2, 1]);
  assert.deepEqual(ok(await v1('POST', `${W}/orders`, { ...SO, lines: [...SO.lines].reverse() })), first);
  assert.equal(await orderCount(), before + 1);
  refused(await v1('POST', `${W}/orders`, { ...SO, lines: [{ sku: 'NAIL', qty: 2 }] }), 409, /ใช้ PUT/);
  refused(await v1('POST', `${W}/orders`, { ...SO, shipTo: { name: 'ร้านสอง' } }), 409, /ใช้ PUT/);
  refused(await v1('POST', `${W}/orders`, { lines: SO.lines }), 400, /ref/);
  refused(await v1('POST', `${W}/orders`, { ref: 'X', lines: [{ sku: 'NOPE', qty: 1 }] }), 400, /รายการที่ 1.*ไม่พบสินค้า/);
  refused(await v1('GET', `${W}/orders/NOPE`), 404, /ไม่พบใบเบิก/);
});

test('an order can be changed until it is picked, and then followed to the truck', async () => {
  const changed = ok(await v1('PUT', `${W}${at}`, { ...SO, lines: [{ sku: 'NAIL', qty: 70 }] }));
  assert.deepEqual([changed.lines, changed.shipTo.name], [[{ sku: 'NAIL', qty: 70, uom: 'PCS', lotNo: '' }], 'ร้านหนึ่ง']);
  const id = await idOf(SO.ref);
  await inside('POST', `orders/${id}/pick`, { save: true, plan: (await inside('POST', `orders/${id}/pick`, {})).key });
  const picked = ok(await v1('GET', `${W}${at}`));
  assert.equal(picked.status, 'picked');
  assert.deepEqual(picked.parts[0].picked, [{ sku: 'NAIL', qty: 70, uom: 'PCS', lots: [{ lotNo: 'N1', expiryDate: null, qty: 60 }, { lotNo: 'N2', expiryDate: null, qty: 10 }] }]);
  refused(await v1('PUT', `${W}${at}`, SO), 409, /เบิกไปแล้ว/);
  refused(await v1('DELETE', `${W}${at}`), 409, /เบิกไปแล้ว/);

  // the packing table starts from the recipient that was sent
  const packing = await inside('GET', `packings/${id}`);
  assert.deepEqual([packing.status, packing.recipient, packing.address, packing.phone, packing.packages], ['open', 'ร้านหนึ่ง', 'กรุงเทพ', '02', []]);
  const { revision } = await inside('PUT', `packings/${id}`, { revision: packing.revision, recipient: 'ร้านหนึ่ง สาขาใหม่', packages: [{ kind: 'box', lines: [{ sku: 'NAIL', qty: 70 }] }], done: true });
  assert.equal(ok(await v1('GET', `${W}${at}`)).status, 'packed');
  const carrierId = ok(await call('POST', '/api/carriers', { name: 'ขนส่งทดสอบ', trackingUrl: 'https://t.example.com/?q={no}' })).id;
  await inside('POST', 'shipments', { orders: [{ id, revision }], carrierId, trackingNo: 'TH 1' });
  const { status, parts: [{ shipment }] } = ok(await v1('GET', `${W}${at}`));
  assert.deepEqual([status, shipment.carrier, shipment.trackingNo, shipment.trackingUrl], ['shipped', 'ขนส่งทดสอบ', 'TH 1', 'https://t.example.com/?q=TH%201']);
  // a late repeat of the same document still changes nothing
  assert.equal(ok(await v1('POST', `${W}/orders`, { ...SO, lines: [{ sku: 'NAIL', qty: 70 }] })).status, 'shipped');
});

test('what could not be found follows as a second part, to the same recipient', async () => {
  ok(await v1('POST', `${W}/orders`, { ...SO, ref: 'SO-PART', lines: [{ sku: 'GLUE', qty: 15 }] }));
  const orderIds = [await idOf('SO-PART')];
  const { key: plan } = await inside('POST', 'rounds', { orderIds });
  await inside('POST', 'rounds', { orderIds, save: true, plan });
  const [{ id: round }] = await sql("SELECT id FROM pick_rounds WHERE status = 'open'");
  const walk = await inside('GET', `rounds/${round}/zones/A`);
  const [{ balance_id: balanceId }] = await sql('SELECT balance_id FROM pick_round_picks WHERE round_id = $1', [round]);
  const missing = await inside('POST', `rounds/${round}/zones/A/missing`, { plan: walk.key, balanceId, found: 9 });
  await inside('POST', `rounds/${round}/zones/A/pick`, { plan: missing.key ?? (await inside('GET', `rounds/${round}/zones/A`)).key });
  const order = ok(await v1('GET', `${W}/orders/SO-PART`));
  assert.deepEqual([order.status, order.parts.map((p: any) => p.status), order.lines[0].qty], ['open', ['picked', 'open'], 15]);
  const [rest] = await sql("SELECT k.recipient FROM pick_orders o JOIN packings k ON k.order_id = o.id WHERE o.ref_doc = 'SO-PART' AND o.rest_of IS NOT NULL");
  assert.equal(rest.recipient, 'ร้านหนึ่ง');
});

test('a cancelled number is not made again by a repeat, and cancelling twice is fine', async () => {
  const doc = { ref: 'SO-C', lines: [{ sku: 'GLUE', qty: 1 }] };
  ok(await v1('POST', `${W}/orders`, doc));
  for (let i = 0; i < 2; i++) assert.equal(ok(await v1('DELETE', `${W}/orders/SO-C`)).status, 'cancelled');
  refused(await v1('POST', `${W}/orders`, doc), 409, /ถูกยกเลิกไปแล้ว/);
});

test('orders are listed by day and page, each once', async () => {
  const seen: string[] = [];
  let next: string | null = '0';
  do { const page: any = ok(await v1('GET', `${W}/orders?limit=2&after=${next}`)); seen.push(...page.orders.map((o: any) => o.ref)); next = page.next; } while (next);
  for (const ref of ['ST-1', SO.ref, 'SO-PART', 'SO-C']) assert.equal(seen.filter((r) => r === ref).length, 1, ref);
  assert.deepEqual(ok(await v1('GET', `${W}/orders?since=2090-01-01`)).orders, []);
  refused(await v1('GET', `${W}/orders?since=soon`), 400, /since/);
});

// ───────────────────────────── purchase orders and the ledger ─────────────────────────────

test('a purchase order is sent once, received in the warehouse, and read back without names or cells', async () => {
  const po = { code: 'PO/9', supplier: 'โรงงาน', expectedDate: '2090-01-31', lines: [{ sku: 'GLUE', qty: 30 }] };
  const path = `${W}/purchases/PO%2F9`;
  const first = ok(await v1('POST', `${W}/purchases`, po));
  assert.deepEqual(ok(await v1('POST', `${W}/purchases`, po)), first);
  refused(await v1('POST', `${W}/purchases`, { ...po, supplier: 'อื่น' }), 409, /ใช้ PUT/);
  assert.equal(ok(await v1('PUT', path, { ...po, code: 'ignored', lines: [{ sku: 'GLUE', qty: 40 }] })).lines[0].ordered, 40);

  const [{ id, lines: [line] }] = (await inside('GET', 'purchases')).open.filter((o: any) => o.code === 'PO/9');
  const rows = [{ lineId: line.id, qty: 25, lotNo: 'G9', toCode: cell }];
  await inside('POST', `purchases/${id}/receive`, { rows, refDoc: 'DO-1', save: true, plan: (await inside('POST', `purchases/${id}/receive`, { rows, refDoc: 'DO-1' })).key });
  const now = ok(await v1('GET', path));
  assert.deepEqual([now.status, now.lines[0].arrived, now.deliveries[0].refDoc, now.deliveries[0].goods[0].lotNo], ['open', 25, 'DO-1', 'G9']);
  assert.ok(!JSON.stringify(now).includes('@'));
  refused(await v1('PUT', path, { ...po, lines: [{ sku: 'GLUE', qty: 20 }] }), 409, /ลดต่ำกว่านี้ไม่ได้/);
  refused(await v1('DELETE', path), 409, /รับเข้าไปบางส่วนแล้ว/);
  assert.ok(ok(await v1('GET', `${W}/purchases`)).purchases.some((p: any) => p.code === 'PO/9'));

  ok(await v1('POST', `${W}/purchases`, { ...po, code: 'PO-C' }));
  for (let i = 0; i < 2; i++) assert.equal(ok(await v1('DELETE', `${W}/purchases/PO-C`)).status, 'cancelled');
  refused(await v1('POST', `${W}/purchases`, { ...po, code: 'PO-C' }), 409, /ถูกยกเลิกไปแล้ว/);
});

test('the feed gives every movement once, in order, and never one that may still be overtaken', async () => {
  const all = async (from: string) => {
    const seen: any[] = [];
    let page: any, cursor = from;
    do { page = ok(await v1('GET', `/movements?limit=3&${cursor}`)); seen.push(...page.movements); cursor = `after=${encodeURIComponent(page.next ?? '')}`; } while (page.more);
    return { seen, cursor };
  };
  const mine = (ms: any[]) => ms.filter((m) => ['NAIL', 'GLUE'].includes(m.sku));
  const early = await all('');
  assert.deepEqual(mine(early.seen), [], 'written this moment: not yet');
  // three minutes later, all at one moment, so only the id tells them apart
  await sql("UPDATE stock_movements SET created_at = now() - interval '3 minutes' WHERE product_id IN (SELECT id FROM products WHERE sku IN ('NAIL', 'GLUE'))");
  const { seen, cursor } = await all(early.cursor === 'after=' ? '' : early.cursor);
  const [{ n }] = await sql("SELECT count(*)::int AS n FROM stock_movements m JOIN products p ON p.id = m.product_id WHERE p.sku IN ('NAIL', 'GLUE')");
  assert.equal(mine(seen).length, n);
  assert.equal(new Set(seen.map((m) => m.id)).size, seen.length);
  const pick = seen.find((m) => m.ref === SO.ref);
  assert.deepEqual([pick.type, pick.to, pick.from.condition, /^PICK-\d+$/.test(pick.document)], ['pick', null, 'good', true]);
  assert.ok(!JSON.stringify(seen).includes('@'));
  assert.deepEqual((await all(cursor)).seen, [], 'nothing new, and the cursor stays');
  refused(await v1('GET', '/movements?after=abc'), 400, /next/);
  refused(await v1('GET', '/movements?since=2027-02-31x'), 400, /since/);
});

test('history names the system that did it', async () => {
  const [made] = await sql("SELECT actor FROM audit_log WHERE entity = 'pick_order' AND action = 'create' AND after ->> 'refDoc' = $1", [SO.ref]);
  assert.equal(made.actor, 'API · ร้านออนไลน์');
  const { events } = ok(await call('GET', `/api/history?from=2020-01-01&to=2090-01-01&kind=people`, undefined, ADMIN));
  assert.ok(events.some((e: any) => e.entity === 'api_key' && e.action === 'revoke' && e.items[0].label === 'บัญชี'));
});
