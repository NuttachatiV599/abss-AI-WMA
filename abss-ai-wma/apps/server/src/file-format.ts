// What a file from an ERP must look like, and reading one that does. No database here: src/files.ts does the rest.
// A file is refused for its name, its extension, its encoding, its headings, or a row that does not fit them; every
// problem is named with its row, so whoever made the file can mend it in one go.

import { httpError } from './errors.ts';
import { blank, text } from './fields.ts';

export type FileKind = 'products' | 'purchases' | 'orders';
export interface Problem { /** As a text editor counts them; null when it is about the whole file. */ row: number | null; text: string }
interface Field { id: string; name: string; required?: boolean; /** The SAP field this usually is. */ sap: string; samples: [string, string] }

/** The fields a file of each kind can carry. A file must have the required ones, and nothing that is not here. */
export const FILE_KINDS: Record<FileKind, { name: string; fields: Field[] }> = {
  products: { name: 'สินค้า', fields: [
    { id: 'sku', name: 'SKU', required: true, sap: 'MATNR', samples: ['000000000000100001', '000000000000100002'] },
    { id: 'name', name: 'ชื่อสินค้า', required: true, sap: 'MAKTX', samples: ['SAMPLE OIL 18L', 'SAMPLE BOX'] },
    { id: 'baseUom', name: 'หน่วยนับหลัก', required: true, sap: 'MEINS', samples: ['CAN', 'PCS'] },
    { id: 'category', name: 'หมวด', sap: 'MATKL', samples: ['OIL', 'PACKING'] },
    { id: 'barcode', name: 'บาร์โค้ด', sap: 'EAN11', samples: ['', ''] },
    { id: 'lotControl', name: 'คุม Lot (X = คุม)', sap: 'XCHPF', samples: ['X', ''] },
  ] },
  purchases: { name: 'ใบสั่งซื้อ', fields: [
    { id: 'document', name: 'เลขที่ใบสั่งซื้อ', required: true, sap: 'EBELN', samples: ['4500000001', '4500000001'] },
    { id: 'item', name: 'เลขรายการ (ไม่เก็บ)', sap: 'EBELP', samples: ['00010', '00020'] },
    { id: 'supplier', name: 'ผู้ขาย', sap: 'NAME1', samples: ['SAMPLE SUPPLIER', 'SAMPLE SUPPLIER'] },
    { id: 'sku', name: 'SKU', required: true, sap: 'MATNR', samples: ['000000000000100001', '000000000000100002'] },
    { id: 'qty', name: 'จำนวน', required: true, sap: 'MENGE', samples: ['100', '20'] },
    { id: 'uom', name: 'หน่วย', sap: 'MEINS', samples: ['CAN', 'PCS'] },
    { id: 'expectedDate', name: 'วันนัดส่ง', sap: 'EINDT', samples: ['20270131', '20270131'] },
    { id: 'warehouse', name: 'คลังหรือโรงงาน', sap: 'WERKS', samples: ['', ''] },
  ] },
  orders: { name: 'ใบเบิก', fields: [
    { id: 'document', name: 'เลขเอกสารส่งของ', required: true, sap: 'VBELN', samples: ['0080000001', '0080000001'] },
    { id: 'item', name: 'เลขรายการ (ไม่เก็บ)', sap: 'POSNR', samples: ['000010', '000020'] },
    { id: 'sku', name: 'SKU', required: true, sap: 'MATNR', samples: ['000000000000100001', '000000000000100002'] },
    { id: 'qty', name: 'จำนวน', required: true, sap: 'LFIMG', samples: ['10', '2'] },
    { id: 'uom', name: 'หน่วย', sap: 'VRKME', samples: ['CAN', 'PCS'] },
    { id: 'lotNo', name: 'Lot', sap: 'CHARG', samples: ['', ''] },
    { id: 'shipName', name: 'ผู้รับ', sap: 'NAME1', samples: ['SAMPLE CUSTOMER', 'SAMPLE CUSTOMER'] },
    { id: 'shipAddress', name: 'ที่อยู่', sap: 'STRAS', samples: ['1 SAMPLE ROAD', '1 SAMPLE ROAD'] },
    { id: 'shipPhone', name: 'โทร', sap: 'TELF1', samples: ['', ''] },
    { id: 'warehouse', name: 'คลังหรือโรงงาน', sap: 'WERKS', samples: ['', ''] },
  ] },
};
export const KIND_IDS = Object.keys(FILE_KINDS) as FileKind[];

export const EXTENSIONS = ['csv', 'txt', 'dat'];
export const SEPARATORS: Record<string, string> = { ';': '; (อัฒภาค)', ',': ', (จุลภาค)', '|': '| (ขีดตั้ง)', '\t': 'Tab' };
export const ENCODINGS: Record<string, string> = { 'utf-8': 'UTF-8', 'windows-874': 'Windows-874 (TIS-620)' };
export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_FILE_ROWS = 5000;

export interface FileFormat {
  on: boolean;
  /** How the file's name starts, whatever the case. */
  prefix: string;
  extension: string; separator: string; encoding: string;
  /** What stands before the decimals: 1,234.5 or 1.234,5 */
  decimal: string;
  /** Field → its heading in the file; an optional field without one is not expected. */
  columns: Record<string, string>;
}
export interface FileSettings {
  formats: Record<FileKind, FileFormat>;
  /** Where a document goes that names no warehouse. */
  warehouse: string | null;
  /** Their plant code → our warehouse code. */
  plants: Record<string, string>;
}

const usual = (kind: FileKind, prefix: string): FileFormat => ({
  on: true, prefix, extension: 'csv', separator: ';', encoding: 'utf-8', decimal: '.', columns: Object.fromEntries(FILE_KINDS[kind].fields.map((f) => [f.id, f.sap])),
});
export const DEFAULT_SETTINGS: FileSettings = {
  formats: { products: usual('products', 'MAT'), purchases: usual('purchases', 'PO'), orders: usual('orders', 'DO') }, warehouse: null, plants: {},
};

/** Headings are compared without case and the spaces around them. */
const plain = (heading: string) => heading.normalize('NFC').trim().toUpperCase();

/** The settings a person sent, checked. That the warehouses exist is for the caller to check. */
export function readSettings(input: any): FileSettings {
  const object = (v: unknown, what: string): Record<string, any> => {
    if (v === null || typeof v !== 'object' || Array.isArray(v)) throw httpError(400, `${what}ไม่ถูกต้อง`);
    return v as Record<string, any>;
  };
  const given = object(object(input, 'การตั้งค่า').formats, 'รูปแบบไฟล์');
  const formats = Object.fromEntries(KIND_IDS.map((kind) => {
    const f = object(given[kind], `รูปแบบไฟล์${FILE_KINDS[kind].name}`);
    const fail = (why: string) => httpError(400, `ไฟล์${FILE_KINDS[kind].name}: ${why}`);
    const one = (v: unknown, from: string[], what: string) => { if (!from.includes(v as string)) throw fail(`เลือก${what}`); return v as string; };
    const prefix = String(f.prefix ?? '').trim().toUpperCase();
    if (!/^[A-Z0-9_-]{1,30}$/.test(prefix)) throw fail('ชื่อไฟล์ขึ้นต้นด้วย ใช้ A-Z, 0-9, - และ _ ไม่เกิน 30 ตัว');
    const separator = one(f.separator, Object.keys(SEPARATORS), 'ตัวคั่น');
    const headings = object(f.columns, 'หัวคอลัมน์');
    const columns: Record<string, string> = {};
    const seen = new Map<string, string>();
    for (const field of FILE_KINDS[kind].fields) {
      const heading = text(headings[field.id], `หัวคอลัมน์ ${field.name}`, 60, false);
      if (!heading) { if (field.required) throw fail(`ใส่หัวคอลัมน์ของ ${field.name}`); continue; }
      if (heading.includes(separator) || heading.includes('"')) throw fail(`หัวคอลัมน์ ${heading} มีตัวคั่นหรือเครื่องหมาย " อยู่ข้างใน`);
      if (seen.has(plain(heading))) throw fail(`หัวคอลัมน์ ${heading} ใช้กับ ${seen.get(plain(heading))} แล้ว`);
      seen.set(plain(heading), field.name);
      columns[field.id] = heading;
    }
    return [kind, {
      on: f.on !== false, prefix, extension: one(f.extension, EXTENSIONS, 'นามสกุลไฟล์'), separator,
      encoding: one(f.encoding, Object.keys(ENCODINGS), 'รหัสตัวอักษร'), decimal: one(f.decimal, ['.', ','], 'จุดทศนิยม'), columns,
    }];
  })) as Record<FileKind, FileFormat>;
  const prefixes = KIND_IDS.map((k) => formats[k].prefix);
  if (new Set(prefixes).size < prefixes.length) throw httpError(400, 'ชื่อไฟล์แต่ละแบบต้องขึ้นต้นไม่ซ้ำกัน');

  const plants: Record<string, string> = {};
  for (const [plant, warehouse] of Object.entries(object(input.plants ?? {}, 'รหัสโรงงาน'))) {
    if (Object.keys(plants).length >= 200) throw httpError(400, 'รหัสโรงงานได้ไม่เกิน 200 รายการ');
    plants[text(plant, 'รหัสโรงงาน', 20)!.toUpperCase()] = text(warehouse, `รหัสคลังของ ${plant}`, 20)!.toUpperCase();
  }
  return { formats, warehouse: text(input.warehouse, 'รหัสคลัง', 20, false)?.toUpperCase() ?? null, plants };
}

/** Which kind of file this name is, or what is wrong with the name. The longest beginning that fits wins. */
export function matchName(name: string, settings: FileSettings): { kind: FileKind | null; problems: Problem[] } {
  const open = KIND_IDS.filter((k) => settings.formats[k].on);
  const kind = open.filter((k) => name.toUpperCase().startsWith(settings.formats[k].prefix))
    .sort((a, b) => settings.formats[b].prefix.length - settings.formats[a].prefix.length)[0] ?? null;
  const extension = /\.([^.]*)$/.exec(name)?.[1]?.toLowerCase() ?? '';
  const wanted = kind ? [settings.formats[kind].extension] : [...new Set(open.map((k) => settings.formats[k].extension))];
  const problems: Problem[] = [];
  if (open.length === 0) problems.push({ row: null, text: 'ปิดรับไฟล์ทุกแบบอยู่' });
  else {
    if (!wanted.includes(extension)) problems.push({ row: null, text: `นามสกุลไฟล์ไม่ตรง ได้ ${extension ? `.${extension}` : 'ไฟล์ไม่มีนามสกุล'} ต้องเป็น ${wanted.map((e) => `.${e}`).join(' หรือ ')}` });
    if (!kind) problems.push({ row: null, text: `ชื่อไฟล์ไม่ตรง ต้องขึ้นต้นด้วย ${open.map((k) => `${settings.formats[k].prefix} (${FILE_KINDS[k].name})`).join(', ')}` });
  }
  return { kind, problems };
}

export interface FileRow { row: number; values: Record<string, string> }

/** The rows of a file by field, with numbers and codes as we write them. With any problem the rows are not to be used. */
export function parseFile(bytes: Uint8Array, kind: FileKind, format: FileFormat): { rows: FileRow[]; problems: Problem[] } {
  const whole = (text: string) => ({ rows: [], problems: [{ row: null, text }] });
  const content = decode(bytes, format.encoding);
  if (content === null) return whole(`อ่านตัวอักษรไม่ได้ ไฟล์ไม่ใช่ ${ENCODINGS[format.encoding]}`);
  let lines: Cells[];
  try { lines = split(content, format.separator); } catch (e: any) { if (!e.statusCode) throw e; return whole(e.message); }
  const [head, ...body] = lines;
  if (!head) return whole('ไฟล์ว่าง');

  const problems: Problem[] = [];
  const fields = FILE_KINDS[kind].fields.filter((f) => format.columns[f.id]);
  const known = new Map(fields.map((f) => [plain(format.columns[f.id]!), f]));
  const headings = head.cells.map(plain);
  const missing = fields.filter((f) => f.required && !headings.includes(plain(format.columns[f.id]!)));
  const strange = head.cells.filter((h) => !known.has(plain(h)));
  const twice = head.cells.filter((h, i) => known.has(plain(h)) && headings.indexOf(plain(h)) !== i);
  if (head.cells.length === 1 && missing.length > 0) problems.push({ row: head.row, text: `แยกคอลัมน์ไม่ได้ ตัวคั่นต้องเป็น ${SEPARATORS[format.separator]}` });
  if (missing.length > 0) problems.push({ row: head.row, text: `ขาดคอลัมน์ ${missing.map((f) => `${format.columns[f.id]} (${f.name})`).join(', ')}` });
  if (strange.length > 0 && head.cells.length > 1) problems.push({ row: head.row, text: `มีคอลัมน์ที่ไม่ได้กำหนดไว้ ${strange.slice(0, 10).map((h) => (h.trim() ? h.trim().slice(0, 40) : '(ว่าง)')).join(', ')}` });
  if (twice.length > 0) problems.push({ row: head.row, text: `คอลัมน์ซ้ำ ${twice.map((h) => h.trim()).join(', ')}` });
  if (problems.length > 0) return { rows: [], problems };
  if (body.length === 0) return whole('มีแต่หัวคอลัมน์ ไม่มีรายการ');
  if (body.length > MAX_FILE_ROWS) return whole(`มี ${body.length.toLocaleString('en')} แถว รับได้ไฟล์ละไม่เกิน ${MAX_FILE_ROWS.toLocaleString('en')} แถว`);

  const order = headings.map((h) => known.get(h)!);
  const rows = body.map(({ row, cells }): FileRow => {
    if (cells.length !== order.length) problems.push({ row, text: `มี ${cells.length} คอลัมน์ แต่หัวไฟล์มี ${order.length}` });
    const values: Record<string, string> = {};
    order.forEach((field, i) => {
      const value = (cells[i] ?? '').trim();
      if (!value) {
        if (field.required && cells.length === order.length) problems.push({ row, text: `${format.columns[field.id]} (${field.name}) ว่าง` });
        return;
      }
      const read = readValue(field.id, value, format.decimal);
      if (read === null) problems.push({ row, text: `${format.columns[field.id]} ${notNumber(value, format.decimal)}` });
      else values[field.id] = read;
    });
    return { row, values };
  });
  return { rows, problems };
}

const notNumber = (value: string, decimal: string) => `"${value.slice(0, 20)}" ไม่ใช่ตัวเลขแบบ ${decimal === '.' ? '1,234.5' : '1.234,5'}`;
/** One value as we write it; null for a quantity that is no number. */
const readValue = (field: string, value: string, decimal: string): string | null =>
  (field === 'sku' ? material(value) : field === 'qty' ? quantity(value, decimal) : field === 'expectedDate' ? day(value) : value);

/** Rows a person matched to our fields in the browser (public/sap-import.js). A number from Excel is one already. */
export function readRows(given: unknown, kind: FileKind, decimal: unknown): { rows: FileRow[]; problems: Problem[] } {
  if (!Array.isArray(given) || given.length === 0) throw httpError(400, 'ไม่มีรายการในไฟล์');
  if (given.length > MAX_FILE_ROWS) throw httpError(400, `ส่งได้ครั้งละไม่เกิน ${MAX_FILE_ROWS.toLocaleString('en')} แถว`);
  const sign = decimal === ',' ? ',' : '.';
  const problems: Problem[] = [];
  const rows = given.map((r: any): FileRow => {
    const row = Number(r?.row) || 0;
    const values: Record<string, string> = {};
    for (const field of FILE_KINDS[kind].fields) {
      const raw = r?.values?.[field.id];
      const value = String(raw ?? '').trim();
      if (!value) {
        if (field.required) problems.push({ row, text: `${field.name} ว่าง` });
        continue;
      }
      const read = readValue(field.id, value, typeof raw === 'number' ? '.' : sign);
      if (read === null) problems.push({ row, text: `${field.name} ${notNumber(value, sign)}` });
      else values[field.id] = read;
    }
    return { row, values };
  });
  return { rows, problems };
}

/** SAP pads a material number that is all digits with zeros, to 18 or 40 places; people and labels know it without them. */
const material = (v: string) => (/^(\d{18}|\d{40})$/.test(v) ? v.replace(/^0+(?=\d)/, '') : v);

/** `1234.5` from 1,234.5 or, with a decimal comma, from 1.234,5. Null when it is written any other way. */
function quantity(v: string, decimal: string): string | null {
  const [thousands, point] = decimal === '.' ? [',', '\\.'] : ['\\.', ','];
  if (!new RegExp(`^(\\d+|\\d{1,3}(${thousands}\\d{3})+)(${point}\\d+)?$`).test(v)) return null;
  return v.replace(new RegExp(thousands, 'g'), '').replace(',', '.');
}

/** SAP writes 20270131 (or 2027.01.31, as each user has set), and zeros for no date. Other ways to write a day are left for fields.ts. */
const day = (v: string) => (/^0+$/.test(v) ? '' : v.replace(/^(\d{4})[./]?(\d{2})[./]?(\d{2})$/, '$1-$2-$3'));

function decode(bytes: Uint8Array, encoding: string): string | null {
  if (encoding === 'utf-8') {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { return null; }
  }
  // Written out, because Workers and Node do not know the same encodings.
  let out = '';
  for (const b of bytes) {
    if (b < 0x80 || b === 0xa0) out += String.fromCharCode(b);
    else if ((b >= 0xa1 && b <= 0xda) || (b >= 0xdf && b <= 0xfb)) out += String.fromCharCode(b - 0xa1 + 0x0e01);
    else if (REST_874[b]) out += REST_874[b];
    else return null;
  }
  return out;
}
const REST_874: Record<number, string> = { 0x80: '€', 0x85: '…', 0x91: '‘', 0x92: '’', 0x93: '“', 0x94: '”', 0x95: '•', 0x96: '–', 0x97: '—' };

interface Cells { row: number; cells: string[] }
/** Lines with something in them. A quote opens a quoted cell only at its start, so 2" PIPE needs none. */
function split(content: string, separator: string): Cells[] {
  const lines: Cells[] = [];
  let cells: string[] = [], cell = '', quoted = false, row = 1, from = 1;
  const endLine = () => {
    cells.push(cell);
    if (cells.some((c) => !blank(c))) lines.push({ row: from, cells });
    cells = []; cell = '';
  };
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!;
    if (ch === '\n') row++;
    if (quoted) {
      if (ch !== '"') cell += ch;
      else if (content[i + 1] === '"') { cell += '"'; i++; } else quoted = false;
    } else if (ch === '"' && cell === '') quoted = true;
    else if (ch === separator) { cells.push(cell); cell = ''; }
    else if (ch === '\n') { endLine(); from = row; }
    else if (ch !== '\r' || content[i + 1] !== '\n') cell += ch;
  }
  if (quoted) throw httpError(400, `แถว ${from} เปิดเครื่องหมาย " แล้วไม่ปิด`);
  endLine();
  return lines;
}
