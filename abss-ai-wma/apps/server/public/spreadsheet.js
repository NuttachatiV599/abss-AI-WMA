// Reads the first sheet of an .xlsx file, or a .csv or the text SAP GUI saves (.txt, .xls), and writes a simple .xlsx, with what the browser already has:
// an .xlsx is a zip of XML.
// Values only. Text stays text ("00123"), numbers are numbers, a formula gives its last result.

const MAX_BYTES = 10 * 1024 * 1024;

/** `[{ row: 1, cells: ['SKU', …] }, …]`; `row` is the number Excel shows, and an empty cell is undefined or ''. `from1904` on it is for excelDate(). */
export async function readTable(file) {
  if (file.size > MAX_BYTES) throw new Error('ไฟล์ใหญ่เกิน 10 MB');
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    try { return await readXlsx(bytes); } catch (e) { console.error(e); throw new Error('เปิดไฟล์ Excel นี้ไม่ได้ ลองบันทึกใหม่เป็น .xlsx'); }
  }
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf) throw new Error('ไฟล์ .xls รุ่นเก่าหรือมีรหัสผ่าน เปิดใน Excel แล้วบันทึกเป็น .xlsx');
  // what SAP GUI calls a spreadsheet is text with tabs, or a web page, under the name of an old Excel file
  if (/^\s*(<|MIME-Version)/i.test(new TextDecoder().decode(bytes.subarray(0, 200)).replace(/[\0\ufffd]/g, ''))) throw new Error('ไฟล์นี้เป็นหน้าเว็บที่ตั้งชื่อเป็น Excel เปิดใน Excel แล้วบันทึกเป็น .xlsx');
  if (!/\.(csv|txt|xls)$/i.test(file.name)) throw new Error('ใช้ไฟล์ .xlsx หรือ .csv');
  return readCsv(bytes);
}

/**
 * Finds the heading row (the first of the top 20 with a heading `anchor` knows) and what each column means.
 * `column(heading)` gives `{ key, … }` or null. Returns the filled rows below it as `[{ row, cells: [{ column, heading, value }] }]`.
 */
export function readColumns(table, { anchor, missing, column }) {
  const at = table.slice(0, 20).findIndex(({ cells }) => cells.some((c) => anchor.includes(plainHeading(c))));
  if (at < 0) throw new Error(missing);
  const headings = table[at].cells;
  const columns = Array.from(headings, column);
  const seen = new Set();
  columns.forEach((c, i) => {
    const id = c && `${c.key}${c.pack ?? ''}`;
    if (c && seen.has(id)) throw new Error(`คอลัมน์ "${headings[i]}" ซ้ำความหมายกับคอลัมน์อื่น เหลือไว้คอลัมน์เดียว`);
    seen.add(id);
  });
  const problems = new Map(); // row → what only the file can tell
  const rows = [];
  for (const { row, cells } of table.slice(at + 1)) {
    const filled = cells.flatMap((value, i) => (columns[i] && String(value ?? '').trim() ? [{ column: columns[i], heading: headings[i], value }] : []));
    if (filled.length === 0) continue;
    // Excel keeps 15 digits of a number: a longer code has already been changed
    const cut = filled.find(({ value }) => typeof value === 'number' && Math.abs(value) >= 1e15);
    if (cut) problems.set(row, `"${cut.heading}" ยาวเกิน 15 หลัก Excel ปัดตัวเลขไปแล้ว ตั้งคอลัมน์เป็นข้อความแล้วพิมพ์ใหม่`);
    rows.push({ row, cells: filled });
  }
  return { rows, problems, ignored: headings.filter((h, i) => !columns[i] && String(h ?? '').trim()) };
}
/** A heading is compared without its (unit), spaces, * and case. */
export const plainHeading = (heading) => String(heading ?? '').normalize('NFC').toLowerCase().replace(/\(.*?\)|[\s*_]/g, '');

/** Excel stores a date as a number of days: `YYYY-MM-DD` of it. Text, or a number that is no date, is left as typed. */
export function excelDate(value, { from1904 = false } = {}) {
  if (typeof value !== 'number' || value < 1 || value > 2958465) return String(value);
  return new Date((Math.floor(value) + (from1904 ? 1462 : 0) - 25569) * 86_400_000).toISOString().slice(0, 10);
}

// ───────────────────────── xlsx ─────────────────────────
async function readXlsx(bytes) {
  const file = unzip(bytes);
  const xml = async (path) => new DOMParser().parseFromString(new TextDecoder().decode(await file(path)), 'application/xml');
  const all = (node, tag) => [...node.getElementsByTagNameNS('*', tag)];

  const workbook = await xml('xl/workbook.xml');
  const [sheet] = all(workbook, 'sheet');
  const from1904 = ['1', 'true'].includes(all(workbook, 'workbookPr')[0]?.getAttribute('date1904')); // files from an old Mac
  const relId = [...sheet.attributes].find((a) => a.localName === 'id' && a.prefix).value;
  const rel = all(await xml('xl/_rels/workbook.xml.rels'), 'Relationship').find((r) => r.getAttribute('Id') === relId);
  const target = rel.getAttribute('Target');

  // phonetic hints (rPh) are not part of the text
  const text = (node) => all(node, 't').filter((t) => t.parentNode.localName !== 'rPh').map((t) => t.textContent).join('');
  const shared = file.has('xl/sharedStrings.xml') ? all(await xml('xl/sharedStrings.xml'), 'si').map(text) : [];

  let row = 0;
  const table = all(await xml(target.startsWith('/') ? target.slice(1) : `xl/${target}`), 'row').map((r) => {
    row = Number(r.getAttribute('r')) || row + 1;
    const cells = [];
    for (const c of all(r, 'c')) {
      const at = c.getAttribute('r');
      const value = all(c, 'v')[0]?.textContent;
      const type = c.getAttribute('t') ?? 'n';
      cells[at ? columnIndex(at) : cells.length] =
        type === 's' ? shared[Number(value)] : type === 'inlineStr' ? text(c) : value === undefined || type === 'e' ? '' : type === 'n' ? Number(value) : value;
    }
    return { row, cells: Array.from(cells) };
  });
  return Object.assign(table, { from1904 });
}
const columnIndex = (ref) => [...ref.replace(/\d+/g, '')].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;

/** The day number Excel stores for `YYYY-MM-DD`; '' stays ''. */
export const toExcelDate = (iso) => (iso ? Date.parse(`${iso}T00:00:00Z`) / 86_400_000 + 25569 : '');

/** The files of a zip, by path, unpacked when asked for. */
function unzip(bytes) {
  const view = new DataView(bytes.buffer);
  let end = bytes.length - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error('not a zip');
  const entries = new Map();
  for (let i = 0, at = view.getUint32(end + 16, true); i < view.getUint16(end + 10, true); i++) {
    const nameLength = view.getUint16(at + 28, true);
    entries.set(new TextDecoder().decode(bytes.subarray(at + 46, at + 46 + nameLength)),
      { method: view.getUint16(at + 10, true), size: view.getUint32(at + 20, true), start: view.getUint32(at + 42, true) });
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  const read = async (path) => {
    const e = entries.get(path);
    if (!e) throw new Error(`no ${path}`);
    const from = e.start + 30 + view.getUint16(e.start + 26, true) + view.getUint16(e.start + 28, true);
    const data = bytes.subarray(from, from + e.size);
    if (e.method === 0) return data;
    return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
  };
  return Object.assign(read, { has: (path) => entries.has(path) });
}

/**
 * An .xlsx as a Blob, one `{ name, columns, rows }` per sheet. `columns` are `[{ title, width, format }]`; format 'text' keeps "0012" and "2611-01"
 * as typed, also in the empty rows people fill in, and 'date' shows a date. `rows` are arrays of text and numbers;
 * a date is a number from toExcelDate().
 */
export function writeWorkbook(sheets) {
  const xml = (v) => String(v).replace(/[<>&"]/g, (c) => `&#${c.charCodeAt(0)};`);
  const cell = (v, style) => (v === '' ? '' : typeof v === 'number' ? `<c${style ? ` s="${style}"` : ''}><v>${v}</v></c>` : `<c${style ? ` s="${style}"` : ''} t="inlineStr"><is><t xml:space="preserve">${xml(v)}</t></is></c>`);
  const STYLES = { text: 1, date: 2 };
  const main = 'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const at = (i, row) => String.fromCharCode(65 + i) + row;
  const line = (cells, row, style) => `<row r="${row}">${cells.map((v, i) => cell(v, style(i)).replace('<c', `<c r="${at(i, row)}"`)).join('')}</row>`;
  return zip({
    '[Content_Types].xml': `${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${sheets.map((_, i) => `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join('')}<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/></Types>`,
    '_rels/.rels': `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    'xl/workbook.xml': `${head}<workbook ${main} xmlns:r="${rel}"><sheets>${sheets.map((s, i) => `<sheet name="${xml(s.name)}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`).join('')}</sheets></workbook>`,
    'xl/_rels/workbook.xml.rels': `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, i) => `<Relationship Id="rId${i + 1}" Type="${rel}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`).join('')}<Relationship Id="rId${sheets.length + 1}" Type="${rel}/styles" Target="styles.xml"/></Relationships>`,
    // 0 plain · 1 text · 2 date (14 = the reader's own short date) · 3 heading
    'xl/styles.xml': `${head}<styleSheet ${main}><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="4"><xf xfId="0"/><xf xfId="0" numFmtId="49" applyNumberFormat="1"/><xf xfId="0" numFmtId="14" applyNumberFormat="1"/><xf xfId="0" fontId="1" applyFont="1"/></cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`,
    ...Object.fromEntries(sheets.map(({ columns, rows }, n) => [`xl/worksheets/sheet${n + 1}.xml`, `${head}<worksheet ${main}><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews><cols>${columns.map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width}" customWidth="1" style="${STYLES[c.format] ?? 0}"/>`).join('')}</cols><sheetData>${line(columns.map((c) => c.title), 1, () => 3)}${rows.map((r, i) => line(r, i + 2, (k) => STYLES[columns[k].format])).join('')}</sheetData></worksheet>`])),
  });
}
/** The same with one sheet. */
export const writeXlsx = (name, columns, rows) => writeWorkbook([{ name, columns, rows }]);

/** Files into a zip, not compressed. */
function zip(files) {
  const parts = [], central = [];
  let offset = 0;
  const record = (size, fields) => { // [offset, bytes, value]
    const view = new DataView(new ArrayBuffer(size));
    for (const [at, bytes, value] of fields) bytes === 4 ? view.setUint32(at, value, true) : view.setUint16(at, value, true);
    return new Uint8Array(view.buffer);
  };
  const JAN_1980 = 0x21;
  for (const [path, text] of Object.entries(files)) {
    const [name, data] = [path, text].map((t) => new TextEncoder().encode(t));
    const crc = crc32(data);
    parts.push(record(30, [[0, 4, 0x04034b50], [4, 2, 20], [12, 2, JAN_1980], [14, 4, crc], [18, 4, data.length], [22, 4, data.length], [26, 2, name.length]]), name, data);
    central.push(record(46, [[0, 4, 0x02014b50], [4, 2, 20], [6, 2, 20], [14, 2, JAN_1980], [16, 4, crc], [20, 4, data.length], [24, 4, data.length], [28, 2, name.length], [42, 4, offset]]), name);
    offset += 30 + name.length + data.length;
  }
  const size = central.reduce((n, p) => n + p.length, 0);
  const count = Object.keys(files).length;
  const end = record(22, [[0, 4, 0x06054b50], [8, 2, count], [10, 2, count], [12, 4, size], [16, 4, offset]]);
  return new Blob([...parts, ...central, end], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
}
function crc32(bytes) {
  let crc = -1;
  for (const b of bytes) {
    crc ^= b;
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

// ───────────────────────── csv ─────────────────────────
/** UTF-8, UTF-16 as SAP GUI may save it, or Windows-874 as Thai Excel does. Commas, semicolons, tabs or the bars of a SAP list; quoted cells may hold them. */
export function readCsv(bytes) {
  let text;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) text = new TextDecoder('utf-16le').decode(bytes);
  else try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { text = new TextDecoder('windows-874').decode(bytes); }
  // a title may stand above the headings, so the first line alone does not tell
  const top = text.split(/\r?\n/, 20);
  const most = (separator) => Math.max(...top.map((line) => line.split(separator).length));
  const comma = [',', ';', '\t', '|'].sort((a, b) => most(b) - most(a))[0];
  const table = [];
  let cells = [''], quoted = false;
  const endRow = () => { table.push({ row: table.length + 1, cells }); cells = ['']; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch !== '"') cells[cells.length - 1] += ch;
      else if (text[i + 1] === '"') { cells[cells.length - 1] += '"'; i++; } else quoted = false;
    } else if (ch === '"' && cells.at(-1) === '') quoted = true;
    else if (ch === comma) cells.push('');
    else if (ch === '\n') endRow();
    else if (ch !== '\r') cells[cells.length - 1] += ch;
  }
  if (cells.length > 1 || cells[0]) endRow();
  return table;
}
