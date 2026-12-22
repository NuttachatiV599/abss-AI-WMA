// Reads the first sheet of an .xlsx file, or a .csv, with what the browser already has: an .xlsx is a zip of XML.
// Values only. Text stays text ("00123"), numbers are numbers, a formula gives its last result.

const MAX_BYTES = 10 * 1024 * 1024;

/** `[{ row: 1, cells: ['SKU', …] }, …]`; `row` is the number Excel shows, and an empty cell is undefined or ''. */
export async function readTable(file) {
  if (file.size > MAX_BYTES) throw new Error('ไฟล์ใหญ่เกิน 10 MB');
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (bytes[0] === 0x50 && bytes[1] === 0x4b) {
    try { return await readXlsx(bytes); } catch (e) { console.error(e); throw new Error('เปิดไฟล์ Excel นี้ไม่ได้ ลองบันทึกใหม่เป็น .xlsx'); }
  }
  if (bytes[0] === 0xd0 && bytes[1] === 0xcf) throw new Error('ไฟล์ .xls รุ่นเก่าหรือมีรหัสผ่าน เปิดใน Excel แล้วบันทึกเป็น .xlsx');
  if (!/\.(csv|txt)$/i.test(file.name)) throw new Error('ใช้ไฟล์ .xlsx หรือ .csv');
  return readCsv(bytes);
}

// ───────────────────────── xlsx ─────────────────────────
async function readXlsx(bytes) {
  const file = unzip(bytes);
  const xml = async (path) => new DOMParser().parseFromString(new TextDecoder().decode(await file(path)), 'application/xml');
  const all = (node, tag) => [...node.getElementsByTagNameNS('*', tag)];

  const [sheet] = all(await xml('xl/workbook.xml'), 'sheet');
  const relId = [...sheet.attributes].find((a) => a.localName === 'id' && a.prefix).value;
  const rel = all(await xml('xl/_rels/workbook.xml.rels'), 'Relationship').find((r) => r.getAttribute('Id') === relId);
  const target = rel.getAttribute('Target');

  // phonetic hints (rPh) are not part of the text
  const text = (node) => all(node, 't').filter((t) => t.parentNode.localName !== 'rPh').map((t) => t.textContent).join('');
  const shared = file.has('xl/sharedStrings.xml') ? all(await xml('xl/sharedStrings.xml'), 'si').map(text) : [];

  let row = 0;
  return all(await xml(target.startsWith('/') ? target.slice(1) : `xl/${target}`), 'row').map((r) => {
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
}
const columnIndex = (ref) => [...ref.replace(/\d+/g, '')].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;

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

// ───────────────────────── csv ─────────────────────────
/** UTF-8, or Windows-874 as Thai Excel saves it. Commas, semicolons or tabs; quoted cells may hold them. */
function readCsv(bytes) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { text = new TextDecoder('windows-874').decode(bytes); }
  const first = text.slice(0, text.search(/[\r\n]|$/));
  const comma = [',', ';', '\t'].sort((a, b) => first.split(b).length - first.split(a).length)[0];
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
