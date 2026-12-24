// Draws location labels as SVG, in millimetres: what is on the screen is what comes out of the printer.
// No page and no browser API here; labels.js brings the codes, the font measure and the choices.

import { esc } from './common.js';

/** A sheet is one page of paper. On a roll it is one label; on A4 it holds as many as fit, cut apart afterwards. */
export const PAPERS = {
  a4: { name: 'กระดาษ A4', width: 210, height: 297, margin: 5 }, // office printers leave about 4 mm unprinted
  roll: { name: 'เครื่องพิมพ์ฉลาก (ม้วน)' },
};
export const SIZES = ['100x50', '60x40', '150x100', '200x140'];
export const LIMITS = { width: [40, 200], height: [25, 200] };

const DOT = 25.4 / 203;     // mm: one dot of a common label printer. Bars a whole number of dots wide stay even.
const QUIET = { qr: 4, code128: 10 }; // empty modules a scanner needs around the code
const MIN_DOTS = { qr: 3, code128: 2 };
const CAP = 0.7;            // height of a capital letter, in font sizes

/** How labels of this size lie on the paper. Throws with a reason a person can act on. */
export function sheetOf(paper, { width, height }) {
  for (const [side, value, name] of [['width', width, 'กว้าง'], ['height', height, 'สูง']]) {
    const [min, max] = LIMITS[side];
    if (!(value >= min && value <= max)) throw new RangeError(`ป้ายต้อง${name} ${min}–${max} มม.`);
  }
  if (height > width) throw new RangeError('ป้ายต้องกว้างกว่าหรือเท่ากับสูง ถ้าม้วนเป็นแนวตั้ง ให้สลับตัวเลข แล้วเลือกแนวนอนตอนพิมพ์');
  if (paper === 'roll') return { width, height, cols: 1, rows: 1, left: 0, top: 0 };
  const { width: w, height: h, margin } = PAPERS[paper];
  const cols = Math.floor((w - 2 * margin) / width), rows = Math.floor((h - 2 * margin) / height);
  return { width: w, height: h, cols, rows, left: (w - cols * width) / 2, top: (h - rows * height) / 2 };
}

/** Width of one module in mm, in whole printer dots; throws when the bars would be too thin to scan. */
export function moduleSize(kind, modules, room) {
  const dots = Math.floor(room / (modules + 2 * QUIET[kind]) / DOT + 1e-6);
  if (dots < MIN_DOTS[kind]) throw new RangeError(kind === 'code128' ? 'ป้ายแคบเกินไปสำหรับบาร์โค้ด เลือก QR หรือป้ายที่กว้างขึ้น' : 'ป้ายเล็กเกินไปสำหรับ QR เลือกป้ายที่ใหญ่ขึ้น');
  return dots * DOT;
}

/** The dark modules as one path in module units: a rectangle per run, or per bar for a barcode. */
export function pathOf(symbol, rows = symbol.height) {
  let path = '';
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < symbol.width; x++) {
      if (symbol.data[y * symbol.width + x]) continue;
      const start = x;
      while (x + 1 < symbol.width && !symbol.data[y * symbol.width + x + 1]) x++;
      path += `M${start} ${y}h${x + 1 - start}v1h-${x + 1 - start}z`;
    }
  }
  return path;
}

const mm = (n) => Math.round(n * 1000) / 1000;
const toDot = (n) => Math.round(n / DOT) * DOT; // a code that starts between two dots prints uneven bars
const shorten = (text, max) => ([...text].length > max ? `${[...text].slice(0, max - 1).join('')}…` : text);

/**
 * One label with its top left corner at 0,0. `cell`: { code, place, level, zone, warehouse }; `symbol`: the encoded code;
 * `measure(text)`: how wide the text is at font size 1.
 */
export function drawLabel(cell, symbol, { kind, width, height }, measure) {
  const pad = Math.max(2, Math.min(width, height) * 0.06);
  const text = (value, x, y, size, room, anchor = 'start') => {
    const fitted = Math.min(size, room / measure(value));
    return `<text x="${mm(x)}" y="${mm(y)}" font-size="${mm(fitted)}" text-anchor="${anchor}">${esc(value)}</text>`;
  };
  // The code across the top, as big as the label allows: people read it from the aisle before they scan.
  const codeSize = Math.min((width - 2 * pad) / measure(cell.code), height * 0.42);
  const below = pad + codeSize * CAP;
  const parts = [text(cell.code, width / 2, below, codeSize, width, 'middle')];

  if (kind === 'code128') {
    const about = [cell.warehouse, cell.zone, cell.place, cell.level].filter(Boolean).join(' · ');
    const line = height * 0.1;
    const unit = moduleSize(kind, symbol.width, width);
    const top = below + line * 1.9;
    parts.push(text(about, width / 2, below + line * 1.35, line, width - 2 * pad, 'middle'),
      `<path transform="translate(${toDot(width / 2 - (symbol.width * unit) / 2)} ${mm(top)}) scale(${unit} ${mm(height - pad - top)})" d="${pathOf(symbol, 1)}"/>`);
    return parts.join('');
  }

  const room = Math.min(height - below, width * 0.55);
  const unit = moduleSize(kind, symbol.width, room);
  const box = unit * (symbol.width + 2 * QUIET.qr);
  const middle = below + (height - below) / 2;
  parts.push(`<path transform="translate(${unit * QUIET.qr} ${toDot(middle - (symbol.width * unit) / 2)}) scale(${unit})" d="${pathOf(symbol)}"/>`);
  const lines = [[cell.level, 1.5], [cell.place, 1], [cell.zone, 1], [cell.warehouse, 1]].filter(([value]) => value);
  const units = lines.reduce((sum, [, big]) => sum + big, 0) * 1.4;
  const top = below + height * 0.05, textRoom = height - pad - top; // vowels and tone marks stand above the line
  const size = Math.min(height * 0.13, textRoom / units, ...lines.map(([value, big]) => (width - pad - box) / (measure(value) * big)));
  let y = top + (textRoom - units * size) / 2;
  for (const [value, big] of lines) {
    y += size * big * 1.4;
    parts.push(text(value, box, y - size * big * 0.35, size * big, width - pad - box));
  }
  return parts.join('');
}

/** What the label says about a cell of the scene (GET /api/warehouses/:id/scene). */
export function cellText(location, { warehouse, zoneName, isFloor }) {
  return {
    code: location.code,
    level: isFloor ? '' : `ชั้น ${location.level_no}`,
    place: `แถว ${location.row_no} · ตำแหน่ง ${location.bay_no}`,
    zone: shorten(`โซน ${location.zone_code}${zoneName ? ` ${zoneName}` : ''}`, 28),
    warehouse: shorten(`${warehouse.code} ${warehouse.name}`, 28),
  };
}

/** The pages as SVG text. `labels`: [{ cell, symbol }] in printing order. */
export function drawSheets(labels, { paper, kind, width, height }, measure) {
  const sheet = sheetOf(paper, { width, height });
  const perSheet = sheet.cols * sheet.rows;
  const cut = paper === 'a4' ? `<rect class="cut" width="${width}" height="${height}"/>` : '';
  const sheets = [];
  for (let from = 0; from < labels.length; from += perSheet) {
    const placed = labels.slice(from, from + perSheet).map(({ cell, symbol }, i) => {
      const x = sheet.left + (i % sheet.cols) * width, y = sheet.top + Math.floor(i / sheet.cols) * height;
      return `<g transform="translate(${mm(x)} ${mm(y)})">${cut}${drawLabel(cell, symbol, { kind, width, height }, measure)}</g>`;
    });
    sheets.push(`<svg viewBox="0 0 ${sheet.width} ${sheet.height}" role="img" aria-label="หน้า ${sheets.length + 1}">${placed.join('')}</svg>`);
  }
  return { sheet, sheets };
}
