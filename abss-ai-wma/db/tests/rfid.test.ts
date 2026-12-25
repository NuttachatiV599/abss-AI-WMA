// Integration test: rounds of reading, as apps/rfid-bridge sends them, against the stock; all rolled back.
//   DATABASE_URL=… node --test db/tests/rfid.test.ts      (part of `npm run db:test`)

import { randomUUID } from 'node:crypto';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { DEMO, OTHER, addPeople, call, callWithKey, close, open, sql } from './api.ts';

const ADMIN = 'admin@test.local', BOSS = 'boss@test.local';
let warehouseId: string, code: string, key: string;
let shelf: string[], floor: string[]; // cells: one antenna each on the shelf, two that overlap on the floor
const ok = (res: any) => { assert.equal(res.status, 200, JSON.stringify(res.body)); return res.body; };
const refused = (res: any, status: number, why: RegExp) => { assert.equal(res.status, status, JSON.stringify(res.body)); assert.match(res.body.error, why); };
const rfid = (method: string, path = '', body?: unknown, email?: string) => call(method, `/api/warehouses/${warehouseId}/rfid${path}`, body, email);
const tag = (n: number) => `E280FA4E${String(n).padStart(16, '0')}`;
const tags = (from: number, count: number) => Array.from({ length: count }, (_, i) => tag(from + i));
const move = async (body: object) => ok(await call('POST', '/api/movements', { warehouseId, uom: 'PCS', ...body }));
const seen = (epcs: string[], antenna: number, reads = 5) => epcs.map((epc) => ({ epc, antenna, reads, rssi: -50 }));
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();
const round = (readers: object[], extra: object = {}) => ({ id: randomUUID(), startedAt: minutesAgo(1), endedAt: new Date().toISOString(), readers, ...extra });
const send = (body: unknown, k = key, w = code) => callWithKey(k, 'POST', `/warehouses/${w}/rfid/rounds`, body);
const reader = (id: string, given: object[] = [], extra: object = {}) => ({ code: id, status: 'ok', tags: given, ...extra });
const lines = (area: any) => area.lines.map((l: any) => [l.sku, l.lotNo, l.expected, l.seen]);
const areaOf = async (id: string, cell: string) => ok(await rfid('GET', `/rounds/${id}`)).areas.find((a: any) => a.cells.includes(cell));

before(async () => {
  await open();
  await addPeople([[ADMIN, 'admin', DEMO], ['manager@test.local', 'manager', DEMO], [BOSS, 'admin', OTHER]]);
  const [w] = (await call('GET', '/api/warehouses')).body;
  [warehouseId, code] = [w.id, w.code];
  key = ok(await call('POST', '/api/keys', { name: 'RFID', rights: ['rfid'] }, ADMIN)).key;
  for (const [sku, lotControl] of [['OIL', false], ['SYRUP', true]] as const) ok(await call('POST', '/api/products', { sku, name: sku, baseUom: 'PCS', lotControl }));
  const { locations } = ok(await call('GET', `/api/warehouses/${warehouseId}/scene`));
  // the pilot data leaves room only on racks; to RFID a cell is a cell
  const empty = locations.filter((l: any) => l.occupancy === 'empty' && l.zone_code === 'A').map((l: any) => l.code);
  [shelf, floor] = [empty.slice(0, 3), empty.slice(3, 6)];
  await move({ type: 'receive', sku: 'OIL', qty: 5, toCode: shelf[0] });
  await move({ type: 'receive', sku: 'OIL', qty: 3, toCode: shelf[1] });
  await move({ type: 'receive', sku: 'SYRUP', qty: 40, lotNo: 'L1', toCode: floor[0] });
  await move({ type: 'receive', sku: 'SYRUP', qty: 48, lotNo: 'L1', toCode: floor[1] });
  ok(await rfid('POST', '/readers', { code: 'R1', ports: [
    { port: 1, covers: [shelf[0]!.toLowerCase()], tagged: 'item' }, { port: 2, covers: [shelf[1]], tagged: 'item' },
    { port: 3, covers: floor.slice(0, 2), tagged: 'pallet' }, { port: 4, covers: floor.slice(1), tagged: 'pallet' }] }));
  assert.deepEqual(ok(await call('POST', '/api/rfid/tags', { epcs: tags(1, 8), sku: 'oil' })), { created: 8, changed: 0 });
  ok(await call('POST', '/api/rfid/tags', { epcs: tags(101, 2), sku: 'SYRUP', lotNo: 'L1', pallet: true }));
});
after(close);

test('a round that agrees with the stock: tags at their antenna, pallets over a zone, whatever is left on them', async () => {
  const given = round([reader('R1', [...seen(tags(1, 5), 1), ...seen(tags(6, 3), 2), ...seen([tag(101)], 3), ...seen([tag(102)], 4)])]);
  assert.deepEqual(ok(await send(given)), { id: given.id, repeated: false, tags: 10, unknown: 0, different: 0, unsure: 0 });
  assert.deepEqual(lines(await areaOf(given.id, shelf[0]!)), [['OIL', '', 5, 5]]);
  const ground = await areaOf(given.id, floor[0]!);
  assert.deepEqual([ground.tagged, ground.cells.sort(), ground.ports.map((p: any) => p.port)], ['pallet', [...floor].sort(), [3, 4]], 'ports that share a cell are one area');
  assert.deepEqual(lines(ground), [['SYRUP', 'L1', 2, 2]]);
  assert.deepEqual(ok(await send(given)), { id: given.id, repeated: true, tags: 10, unknown: 0, different: 0, unsure: 0 }, 'sent again, it is the same round');
});

test('missing, misplaced and unknown tags show, a tag counts where it is read best, and stock does not move', async () => {
  const before = (await sql('SELECT count(*) AS n FROM stock_movements'))[0].n;
  const given = round([reader('R1', [
    ...seen(tags(1, 4), 1), ...seen(tags(1, 4), 2, 1), // the neighbour hears them faintly
    ...seen(tags(5, 4), 2), ...seen(tags(101, 1), 3), ...seen(['3005fb63ac1f3681ec880468'], 4), ...seen([tag(102)], 9)])]);
  assert.deepEqual(ok(await send(given)), { id: given.id, repeated: false, tags: 11, unknown: 1, different: 3, unsure: 0 });
  assert.deepEqual(lines(await areaOf(given.id, shelf[0]!)), [['OIL', '', 5, 4]]);
  assert.deepEqual(lines(await areaOf(given.id, shelf[1]!)), [['OIL', '', 3, 4]]);
  assert.deepEqual(lines(await areaOf(given.id, floor[0]!)), [['SYRUP', 'L1', 2, 1]]);
  assert.equal((await sql('SELECT count(*) AS n FROM stock_movements'))[0].n, before);
  const page = ok(await rfid('GET'));
  assert.equal(page.latest.unplaced, 1);
  assert.deepEqual(page.unknown.map((u: any) => [u.epc, u.reader, u.port]), [['3005FB63AC1F3681EC880468', 'R1', 4]]);
  const [found] = ok(await call('GET', `/api/rfid/tags?q=${tag(5)}`)).tags;
  assert.deepEqual([found.sku, found.qty, found.reader, found.port], ['OIL', 1, 'R1', 2]);
});

test('a reader that kept silent or an antenna that came loose accuses nobody', async () => {
  const loose = round([reader('R1', [...seen(tags(1, 5), 1), ...seen(tags(101, 2), 3)], { antennas: { 1: 'connected', 2: 'disconnected' } })]);
  assert.deepEqual([ok(await send(loose)).different, (await areaOf(loose.id, shelf[1]!)).unsure], [0, 'R1 เสา 2 หลุด']);
  const silent = round([reader('R1', [], { status: 'silent' })]);
  const answer = ok(await send(silent));
  assert.deepEqual([answer.different, answer.unsure], [0, 3]);
  // a bridge of another part of the warehouse: R1 is not its business
  assert.deepEqual(ok(await rfid('GET', `/rounds/${ok(await send(round([reader('ELSEWHERE')]))).id}`)).areas, []);
  assert.deepEqual(ok(await rfid('GET')).readers.map((r: any) => [r.code, r.status, r.ports.length]), [['ELSEWHERE', 'ok', 0], ['R1', 'silent', 4]], 'an unknown reader introduces itself');
});

test('a round that comes late is compared with the stock of its own time, and does not overwrite newer news', async () => {
  // everything in this test runs in one transaction, so the ledger is told that the goods came long ago
  await sql("UPDATE stock_movements SET created_at = now() - interval '2 hours' WHERE product_id IN (SELECT id FROM products WHERE sku IN ('OIL', 'SYRUP'))");
  await move({ type: 'pick', sku: 'OIL', qty: 2, fromCode: shelf[0] });
  await move({ type: 'transfer', sku: 'OIL', qty: 1, fromCode: shelf[1], toCode: shelf[2] });
  const all = [...seen(tags(1, 5), 1), ...seen(tags(6, 3), 2), ...seen(tags(101, 2), 3)];
  const late = round([reader('R1', all)], { startedAt: minutesAgo(61), endedAt: minutesAgo(60) });
  assert.equal(ok(await send(late)).different, 0);
  assert.equal(ok(await rfid('GET')).readers.find((r: any) => r.code === 'R1').status, 'silent');
  assert.equal(ok(await send(round([reader('R1', all)]))).different, 2, 'now they should be gone');
  const fast = round([reader('R1')], { endedAt: new Date(Date.now() + 3_600_000).toISOString() });
  ok(await send(fast));
  const [{ ahead }] = await sql('SELECT ended_at > clock_timestamp() AS ahead FROM rfid_rounds WHERE id = $1', [fast.id]);
  assert.equal(ahead, false, 'a clock that runs fast is held back');
});

test('what makes no sense is refused, with the reason', async () => {
  for (const [bad, why] of [
    [{}, /UUID/], [round([]), /readers/], [round([reader('ก')]), /ชื่อเครื่องอ่าน/], [round([reader('R1'), reader('R1')]), /ซ้ำ/], [round([reader('R1', [], { status: 'fine' })]), /status/],
    [round([reader('R1', [{ epc: 'xyz', antenna: 1 }])]), /EPC/], [round([reader('R1', [{ epc: tag(1), antenna: 0 }])]), /เสาอากาศ/], [round([reader('R1', [{ epc: tag(1), antenna: 1, reads: -1 }])]), /reads/],
    [round([reader('R1')], { startedAt: 'เมื่อวาน' }), /startedAt/], [round([reader('R1')], { endedAt: minutesAgo(9) }), /หลัง/],
  ] as const) refused(await send(bad), 400, why);
  refused(await send(round([reader('R1')]), key, 'NOPE'), 404, /ไม่พบคลัง/);

  const ports = (...list: object[]) => rfid('POST', '/readers', { code: 'R2', ports: list });
  refused(await ports({ port: 1, covers: ['Z9-99'], tagged: 'item' }), 400, /ไม่พบโซนหรือช่อง Z9-99/);
  refused(await ports({ port: 1, covers: [], tagged: 'item' }, { port: 1, covers: [], tagged: 'item' }), 400, /ซ้ำ/);
  refused(await ports({ port: 1, covers: [], tagged: 'box' }), 400, /ชิ้นหรือที่พาเลท/);
  refused(await ports({ port: 1, covers: [floor[0]], tagged: 'item' }), 409, /นับแบบเดียวกัน/);
  refused(await rfid('POST', '/readers', { code: 'R1' }), 409, /อยู่แล้ว/);
  refused(await rfid('PUT', `/readers/${randomUUID()}`, { code: 'R3' }), 404, /ไม่พบ/);
  refused(await call('POST', '/api/rfid/tags', { epcs: [tag(9)], sku: 'SYRUP' }), 400, /คุม Lot/);
  refused(await call('POST', '/api/rfid/tags', { epcs: [tag(9)], sku: 'NONE' }), 400, /ไม่พบสินค้า/);
  refused(await call('POST', '/api/rfid/tags', { epcs: [], sku: 'OIL' }), 400, /อย่างน้อย/);
});

test('tags are used again, removed, and keep their product from being deleted', async () => {
  ok(await call('POST', '/api/products', { sku: 'NEW', name: 'ใหม่', baseUom: 'PCS' }));
  assert.deepEqual(ok(await call('POST', '/api/rfid/tags', { epcs: [tag(1), tag(1), tag(900)], sku: 'NEW', qty: 12 })), { created: 1, changed: 1 });
  const fresh = ok(await call('GET', '/api/products')).find((p: any) => p.sku === 'NEW');
  refused(await call('DELETE', `/api/products/${fresh.id}`), 409, /แท็ก RFID/);
  assert.deepEqual(ok(await call('POST', '/api/rfid/tags/remove', { epcs: [tag(1), tag(900), tag(901)] })), { removed: 2 });
  ok(await call('DELETE', `/api/products/${fresh.id}`));
});

test('another company sees none of it and can use the same tags', async () => {
  const theirs = ok(await call('POST', '/api/keys', { name: 'RFID', rights: ['rfid'] }, BOSS)).key;
  assert.equal((await send(round([reader('R1')]), theirs)).status, 404);
  assert.equal(ok(await call('GET', '/api/rfid/tags', undefined, BOSS)).total, 0);
  assert.equal((await rfid('GET', '', undefined, BOSS)).body.readers?.length ?? 0, 0);
  ok(await call('POST', '/api/products', { sku: 'THEIRS', name: 'x', baseUom: 'PCS' }, BOSS));
  assert.deepEqual(ok(await call('POST', '/api/rfid/tags', { epcs: [tag(2)], sku: 'THEIRS' }, BOSS)), { created: 1, changed: 0 });
  assert.equal(ok(await call('GET', `/api/rfid/tags?q=${tag(2)}`)).tags[0].sku, 'OIL');
});

test('a reader can be renamed and removed; its rounds stay', async () => {
  const { id } = ok(await rfid('GET')).readers.find((r: any) => r.code === 'R1');
  ok(await rfid('PUT', `/readers/${id}`, { code: 'R1-NEW', ports: [] }));
  const rounds = ok(await rfid('GET')).rounds.length;
  ok(await rfid('DELETE', `/readers/${id}`));
  const page = ok(await rfid('GET'));
  assert.deepEqual([page.readers.map((r: any) => r.code), page.rounds.length], [['ELSEWHERE'], rounds]);
  const [log] = await sql("SELECT warehouse_id FROM audit_log WHERE entity = 'rfid_reader' AND action = 'delete'");
  assert.equal(log.warehouse_id, warehouseId);
});
