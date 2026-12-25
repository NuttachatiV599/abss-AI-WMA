// Integration test: files an ERP drops in a folder, as the program at the customer's side sends them, and the bell; all rolled back.
//   DATABASE_URL=… node --test db/tests/files.test.ts      (part of `npm run db:test`)

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, OTHER, addPeople, call, close, open, sendFile, sql } from './api.ts';

const ADMIN = 'admin@test.local', MANAGER = 'manager@test.local', BOSS = 'boss@test.local';
let key: string, W: string, settings: any;
const ok = (res: any) => { assert.equal(res.status, 200, JSON.stringify(res.body)); return res.body; };
const send = async (name: string, lines: string[], as = key) => ok(await sendFile(as, name, lines.join('\r\n')));
const taken = (r: any) => { assert.equal(r.status, 'accepted', JSON.stringify(r.problems)); return [r.created, r.updated, r.unchanged]; };
const refused = (r: any, ...why: [number | null, RegExp][]) => {
  assert.equal(r.status, 'rejected');
  assert.deepEqual(r.problems.map((p: any) => p.row), why.map(([row]) => row), JSON.stringify(r.problems));
  why.forEach(([, re], i) => assert.match(r.problems[i].text, re));
};
const bell = async (email = MANAGER) => ok(await call('GET', '/api/notifications', undefined, email));
const makeKey = async (name: string, rights: string[], email = ADMIN) => ok(await call('POST', '/api/keys', { name, rights }, email)).key;
const purchase = async (code: string) => ok(await call('GET', `/api/warehouses/${W}/purchases`)).open.find((o: any) => o.code === code);

const MAT = 'MATNR;MAKTX;MEINS;XCHPF', PO = 'EBELN;EBELP;NAME1;MATNR;MENGE;MEINS;EINDT;WERKS', DO = 'VBELN;MATNR;LFIMG;VRKME;NAME1;WERKS';

before(async () => {
  await open();
  await addPeople([[ADMIN, 'admin', DEMO], [MANAGER, 'manager', DEMO], ['operator@test.local', 'operator', DEMO], [BOSS, 'admin', OTHER]]);
  W = (ok(await call('GET', '/api/warehouses')) as any[])[0].id;
  const [{ code }] = await sql('SELECT code FROM warehouses WHERE id = $1', [W]);
  key = await makeKey('SAP', ['view', 'products', 'orders', 'purchases']);
  ({ settings } = ok(await call('GET', '/api/file-settings', undefined, ADMIN)));
  settings.plants = { 1000: code };
  ok(await call('PUT', '/api/file-settings', settings, ADMIN));
  assert.deepEqual(taken(await send('MAT_1.csv', [MAT, '000000000000900001;OIL;CAN;X', '000000000000900002;BOX;PCS;'])), [2, 0, 0]);
});
after(close);

test('products and documents come in, and the same content again changes nothing', async () => {
  assert.equal((await sql("SELECT lot_control FROM products WHERE sku = '900001'"))[0].lot_control, true);
  const lines = [PO, '4500000001;00010;ACME;000000000000900001;100;CAN;20270131;1000', '4500000001;00020;ACME;900002;20;PCS;20270115;1000', '4500000002;00010;ACME;900002;5;PCS;;1000'];
  assert.deepEqual(taken(await send('PO_1.csv', lines)), [2, 0, 0]);
  const order = await purchase('4500000001');
  assert.deepEqual([order.supplier, order.expectedDate, order.lines.map((l: any) => [l.sku, l.qty])], ['ACME', '2027-01-15', [['900001', 100], ['900002', 20]]]);
  assert.equal((await send('PO_1.csv', lines)).repeated, true);
  assert.deepEqual(taken(await send('PO_2.csv', lines)), [0, 0, 2]);
  const [log] = await sql("SELECT actor FROM audit_log WHERE entity = 'purchase_order' AND after ->> 'code' = '4500000001'");
  assert.equal(log.actor, 'API · SAP');
});

test('a changed document is changed, and what people added to it stays', async () => {
  const was = await purchase('4500000002');
  ok(await call('PUT', `/api/warehouses/${W}/purchases/${was.id}`, { code: was.code, supplier: was.supplier, inspect: true, note: 'โทรก่อนส่ง', lines: was.lines, revision: was.revision }));
  assert.deepEqual(taken(await send('PO_3.csv', [PO, '4500000002;00010;ACME;900002;8;PCS;;1000'])), [0, 1, 0]);
  const now = await purchase('4500000002');
  assert.deepEqual([now.lines[0].qty, now.inspect, now.note], [8, true, 'โทรก่อนส่ง']);
  // a lost answer: the older file comes once more, and must not undo the newer one
  await sendFile(key, 'PO_1.csv', [PO, '4500000001;00010;ACME;000000000000900001;100;CAN;20270131;1000', '4500000001;00020;ACME;900002;20;PCS;20270115;1000', '4500000002;00010;ACME;900002;5;PCS;;1000'].join('\r\n'));
  assert.equal((await purchase('4500000002')).lines[0].qty, 8);
});

test('orders: made, changed while open, refused once cancelled', async () => {
  assert.deepEqual(taken(await send('DO_1.csv', [DO, '0080000001;900001;10;CAN;SHOP;1000', '0080000001;900002;2;PCS;SHOP;1000'])), [1, 0, 0]);
  const find = async () => ok(await call('GET', `/api/warehouses/${W}/orders`)).open.find((o: any) => o.refDoc === '0080000001');
  assert.deepEqual(taken(await send('DO_2.csv', [DO, '0080000001;900001;4;CAN;SHOP;1000'])), [0, 1, 0]);
  const order = await find();
  assert.deepEqual(order.lines.map((l: any) => [l.sku, l.qty]), [['900001', 4]]);
  ok(await call('DELETE', `/api/warehouses/${W}/orders/${order.id}`));
  refused(await send('DO_3.csv', [DO, '0080000001;900001;5;CAN;SHOP;1000']), [2, /ถูกยกเลิกไปแล้ว/]);
});

test('one bad row keeps the whole file out, and every bad row is named', async () => {
  const before = (await sql('SELECT count(*) AS n FROM purchase_orders'))[0].n;
  refused(await send('PO_bad.csv', [PO, '4500000009;1;A;900001;1;CAN;;1000', '4500000009;2;A;NONE;1;CAN;;1000', '4500000009;3;A;900001;1;KEG;;1000', '4500000009;4;A;900001;1;CAN;20271340;1000', '4500000009;5;A;900001;1;CAN;;2000']),
    [3, /ไม่พบสินค้า/], [4, /ไม่มีหน่วย KEG/], [5, /วันนัดส่ง/], [6, /ไม่พบคลัง 2000.*จับคู่/]);
  refused(await send('PO_none.csv', ['EBELN;MATNR;MENGE', '4500000009;900001;1']), [2, /ยังไม่ได้ตั้งคลัง/]);
  // the first document is fine, the second is not: neither is kept
  await send('PO_c.csv', [PO, '4500000010;1;A;900001;1;CAN;;1000']);
  const c = await purchase('4500000010');
  ok(await call('DELETE', `/api/warehouses/${W}/purchases/${c.id}`));
  refused(await send('PO_two.csv', [PO, '4500000011;1;A;900001;1;CAN;;1000', '4500000010;1;A;900001;2;CAN;;1000']), [3, /4500000010 ถูกยกเลิก/]);
  assert.equal(Number((await sql('SELECT count(*) AS n FROM purchase_orders'))[0].n), Number(before) + 1);
  refused(await send('MAT_bad.csv', [MAT, '900001;OIL;KG;', '900003;;PCS;']), [3, /MAKTX.*ว่าง/]);
  refused(await send('MAT_bad2.csv', [MAT, '900001;OIL;KG;', '900003;X;PCS;']), [2, /เปลี่ยนหน่วยนับหลักไม่ได้/]);
});

test('the bell counts refused files, per person, until each has been looked at', async () => {
  ok(await call('POST', '/api/notifications/seen', { files: (await bell()).files.map((i: any) => i.id) }));
  assert.equal((await bell()).count, 0);
  const xls = await send('PO_9.xlsx', ['x']);
  refused(xls, [null, /นามสกุลไฟล์ไม่ตรง ได้ \.xlsx ต้องเป็น \.csv/]);
  await send('PO_9.csv', ['A;B', '1;2']);
  await send('MAT_ok.csv', [MAT, '900001;OIL;CAN;X']);
  const { count, files: items } = await bell();
  assert.deepEqual([count, items.map((i: any) => i.name).sort()], [2, ['PO_9.csv', 'PO_9.xlsx']]);
  const left = ok(await call('POST', '/api/notifications/seen', { files: [xls.id] }));
  assert.deepEqual([left.count, left.files[0].name], [1, 'PO_9.csv']);
  assert.ok((await bell(ADMIN)).files.some((i: any) => i.id === xls.id), 'someone else has not looked yet');
  assert.equal(ok(await call('GET', `/api/files/${xls.id}`)).seen, true);
  assert.equal(ok(await call('GET', `/api/files/${xls.id}`, undefined, ADMIN)).seen, false);
  await send('PO_9.xlsx', ['x']);
  assert.equal((await bell()).count, 2, 'dropped again and refused again is news again');
});

test('a refused file that is sent again once the cause is gone leaves the bell by itself', async () => {
  const lines = [PO, '4500000020;1;A;900077;1;PCS;;1000'];
  const file = await send('PO_20.csv', lines);
  assert.ok((await bell()).files.some((i: any) => i.id === file.id));
  await send('MAT_20.csv', [MAT, '900077;NEW;PCS;']);
  assert.deepEqual(taken(await send('PO_20.csv', lines)), [1, 0, 0]);
  assert.ok(!(await bell()).files.some((i: any) => i.id === file.id));
});

test('too big, by its size alone; and names that try to be paths', async () => {
  refused(ok(await sendFile(key, 'PO_big.csv', '', '&size=9000000')), [null, /ไฟล์ใหญ่ 8\.6 MB/]);
  assert.equal((await send('C:\\out\\X.csv', ['x'])).name, 'X.csv');
  assert.equal((await sendFile(key, '', 'x')).status, 400);
});

test('a key sends only the kinds it has the right for, and companies do not meet', async () => {
  const some = await makeKey('บางส่วน', ['products']);
  refused(await send('PO_30.csv', [PO, '4500000030;1;A;900001;1;CAN;;1000'], some), [null, /ไม่มีสิทธิ์/]);
  assert.equal((await sendFile(await makeKey('ดู', ['view']), 'PO_30.csv', 'x')).status, 403);
  assert.deepEqual(ok(await call('GET', '/api/files', undefined, BOSS)).files, []);
  assert.equal((await bell(BOSS)).count, 0);
  const other = await makeKey('SAP', ['products'], BOSS);
  assert.deepEqual(taken(await send('MAT_1.csv', [MAT, '000000000000900001;OIL;CAN;X'], other)), [1, 0, 0], 'the same file is new to another company');
});

test('settings: admins change them, files follow, and history says what changed', async () => {
  const next = structuredClone(settings);
  Object.assign(next.formats.products, { prefix: 'ITEM', extension: 'txt', separator: '\t', decimal: ',' });
  next.formats.products.columns = { sku: 'Material', name: 'Description', baseUom: 'Unit' };
  assert.equal((await call('PUT', '/api/file-settings', next)).status, 403);
  assert.equal((await call('PUT', '/api/file-settings', { ...next, warehouse: 'NOWHERE' }, ADMIN)).status, 400);
  ok(await call('PUT', '/api/file-settings', next, ADMIN));
  assert.deepEqual(taken(await send('item_1.TXT', ['Material\tDescription\tUnit', '900500\tTAB\tPCS'])), [1, 0, 0]);
  refused(await send('ITEM_2.csv', ['x']), [null, /นามสกุล/]);
  const [log] = await sql("SELECT before, after FROM audit_log WHERE entity = 'file_settings' ORDER BY id DESC LIMIT 1");
  assert.match(log.after.productsFile, /^ITEM\*\.txt คั่นด้วย Tab/);
  assert.equal(log.before.purchasesFile, log.after.purchasesFile);
});
