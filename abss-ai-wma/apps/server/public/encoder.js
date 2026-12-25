// Makes QR codes and barcodes for everything AWM prints: location labels and shipping labels.

const VENDOR = '/vendor/zxing';
const FORMATS = {
  qr: { format: 'QRCode', options: 'ecLevel=Q' }, // still reads with a quarter of it worn off
  code128: { format: 'Code128' },
};

let encoder = null;
function loadEncoder() {
  encoder ??= import(`${VENDOR}/es/writer/index.js`).then(async (zxing) => {
    await zxing.prepareZXingModule({ overrides: { locateFile: () => `${VENDOR}/writer/zxing_writer.wasm` }, fireImmediately: true });
    return zxing;
  }).catch((e) => { encoder = null; throw new Error('โหลดตัวสร้างโค้ดไม่ได้ ตรวจสัญญาณ แล้วโหลดหน้าใหม่', { cause: e }); });
  return encoder;
}
const symbols = new Map();
/** The dark and light modules of `code` as a QR (`kind` 'qr') or a Code 128, for pathOf() in label.js. */
export async function encode(code, kind) {
  const key = `${kind} ${code}`;
  if (!symbols.has(key)) {
    const { symbol, error } = await (await loadEncoder()).writeBarcode(code, FORMATS[kind]);
    if (error) throw new Error(`สร้างโค้ดของ ${code} ไม่ได้ (${error})`);
    symbols.set(key, symbol);
  }
  return symbols.get(key);
}
