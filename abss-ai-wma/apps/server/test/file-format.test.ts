import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEFAULT_SETTINGS, FILE_KINDS, KIND_IDS, matchName, parseFile, readSettings, type FileFormat } from '../src/file-format.ts';

const bytes = (s: string) => new TextEncoder().encode(s);
const PO = DEFAULT_SETTINGS.formats.purchases;
const HEAD = 'EBELN;MATNR;MENGE;MEINS;EINDT';
const read = (content: string | Uint8Array, change: Partial<FileFormat> = {}) => parseFile(typeof content === 'string' ? bytes(content) : content, 'purchases', { ...PO, ...change });
const said = (r: { problems: { row: number | null; text: string }[] }) => r.problems.map((p) => `${p.row ?? '-'} ${p.text}`);

test('the name says the kind, and both the extension and the beginning must fit', () => {
  const match = (name: string) => { const { kind, problems } = matchName(name, DEFAULT_SETTINGS); return [kind, problems.length]; };
  assert.deepEqual(['PO_1.csv', 'po_1.CSV', 'MAT.csv', 'DO1.csv'].map(match), [['purchases', 0], ['purchases', 0], ['products', 0], ['orders', 0]]);
  assert.deepEqual(['PO_1.xlsx', 'PO_1', 'X.csv', 'X.pdf', 'PO_1.csv.exe'].map(match), [['purchases', 1], ['purchases', 1], [null, 1], [null, 2], ['purchases', 1]]);
  const both = structuredClone(DEFAULT_SETTINGS);
  both.formats.products.prefix = 'POM';
  assert.equal(matchName('POM_1.csv', both).kind, 'products', 'the longer beginning wins');
  both.formats.products.on = false;
  assert.equal(matchName('POM_1.csv', both).kind, 'purchases');
});

test('SAP spellings: padded materials, dates, numbers with either decimal sign', () => {
  const { rows, problems } = read(`${HEAD}\r\n4500000001;000000000000001234;1,234.500;CAN;20270131\r\n4500000001;0012; 7 ;CAN;00000000\r\n`);
  assert.deepEqual(problems, []);
  assert.deepEqual(rows.map((r) => [r.row, r.values.sku, r.values.qty, r.values.expectedDate]), [[2, '1234', '1234.500', '2027-01-31'], [3, '0012', '7', '']]);
  assert.equal(read(`${HEAD}\n1;A;1.234,5;CAN;`, { decimal: ',' }).rows[0]!.values.qty, '1234.5');
  for (const bad of ['1.234,5', '1,23', '5-', '-5', '1e3', 'abc']) assert.match(said(read(`${HEAD}\n1;A;${bad};CAN;`))[0]!, /^2 MENGE ".*" ไม่ใช่ตัวเลข/, bad);
});

test('quotes: inside a cell they hold separators and line ends, and row numbers stay those of the file', () => {
  const { rows } = read(`${HEAD}\n"45;1";"2"" PIPE";1;"C\nD";\n\n;;;;\n46;3" PIPE;1;CAN;`);
  assert.deepEqual(rows.map((r) => [r.row, r.values.document, r.values.sku]), [[2, '45;1', '2" PIPE'], [6, '46', '3" PIPE']]);
  assert.match(said(read(`${HEAD}\n1;"A;1;CAN;`))[0]!, /ไม่ปิด/);
});

test('headings: any order and case, but none missing, unknown or twice', () => {
  assert.deepEqual(read('menge;Matnr; EBELN \n1;A;45').problems, []);
  assert.match(said(read('EBELN;MATNR\n1;A'))[0]!, /^1 ขาดคอลัมน์ MENGE/);
  assert.match(said(read(`${HEAD};COLOR\n1;A;1;CAN;;red`))[0]!, /ไม่ได้กำหนดไว้ COLOR/);
  assert.match(said(read(`${HEAD};MATNR\n1;A;1;CAN;;A`))[0]!, /คอลัมน์ซ้ำ MATNR/);
  assert.match(said(read(`${HEAD.replaceAll(';', ',')}\n1,A,1,CAN,`))[0]!, /ตัวคั่นต้องเป็น ;/);
});

test('every bad row is named, not only the first', () => {
  assert.deepEqual(said(read(`${HEAD}\n1;A;1;CAN\n;A;1;CAN;\n1;A;x;CAN;`)).map((p) => p.split(' ')[0]), ['2', '3', '4']);
  assert.match(said(read(''))[0]!, /ไฟล์ว่าง/);
  assert.match(said(read(`${HEAD}\n`))[0]!, /ไม่มีรายการ/);
  assert.match(said(read(`${HEAD}\n${'1;A;1;CAN;\n'.repeat(5001)}`))[0]!, /5,001 แถว/);
});

test('Thai in both encodings; the wrong one is refused, not garbled', () => {
  const thai = new Uint8Array([...bytes('EBELN;MATNR;MENGE;NAME1\n1;A;1;'), 0xb9, 0xe9, 0xd3, 0xc1, 0xd1, 0xb9]);
  assert.equal(read(thai, { encoding: 'windows-874' }).rows[0]!.values.supplier, 'น้ำมัน');
  assert.match(said(read(thai))[0]!, /ไม่ใช่ UTF-8/);
  assert.equal(read('\ufeffEBELN;MATNR;MENGE;NAME1\n1;A;1;น้ำมัน').rows[0]!.values.supplier, 'น้ำมัน');
  assert.match(said(read(new Uint8Array([0x50, 0x4b, 3, 4, 0xff, 0xfe])))[0]!, /ไม่ใช่ UTF-8/);
});

test('the sample of every kind reads back clean', () => {
  for (const kind of KIND_IDS) {
    const { fields } = FILE_KINDS[kind];
    const file = [fields.map((f) => f.sap), ...[0, 1].map((i) => fields.map((f) => f.samples[i]))].map((l) => l.join(';')).join('\r\n');
    assert.deepEqual(parseFile(bytes(file), kind, DEFAULT_SETTINGS.formats[kind]).problems, [], kind);
  }
});

test('settings are checked', () => {
  assert.deepEqual(readSettings(structuredClone(DEFAULT_SETTINGS)), DEFAULT_SETTINGS);
  const wrong = (change: (s: any) => void, why: RegExp) => { const s = structuredClone(DEFAULT_SETTINGS); change(s); assert.throws(() => readSettings(s), why); };
  wrong((s) => { s.formats.orders.prefix = 'po'; }, /ไม่ซ้ำกัน/);
  wrong((s) => { s.formats.orders.extension = 'exe'; }, /นามสกุล/);
  wrong((s) => { s.formats.orders.columns.sku = ''; }, /ใส่หัวคอลัมน์ของ SKU/);
  wrong((s) => { s.formats.orders.columns.uom = 'matnr'; }, /ใช้กับ SKU แล้ว/);
  wrong((s) => { s.formats.orders.columns.uom = 'A;B'; }, /ตัวคั่น/);
  wrong((s) => { s.formats = null; }, /ไม่ถูกต้อง/);
});

test('the sender keeps its BOM: without one Windows PowerShell 5.1 garbles its Thai', () => {
  assert.deepEqual([...readFileSync(new URL('../public/awm-files.ps1', import.meta.url)).subarray(0, 3)], [0xef, 0xbb, 0xbf]);
});
