// The description of /api/v1 (public-api.ts) that Postman, code generators and our own page read. OpenAPI 3.0, in Thai.

const str = (description: string, example?: unknown) => ({ type: 'string', description, ...(example === undefined ? {} : { example }) });
const num = (description: string, example?: unknown) => ({ type: 'number', description, ...(example === undefined ? {} : { example }) });
const flag = (description: string) => ({ type: 'boolean', description });
const list = (items: object, description = '') => ({ type: 'array', items, ...(description ? { description } : {}) });
const obj = (properties: Record<string, object>, required: string[] = [], description = '') =>
  ({ type: 'object', properties, ...(required.length ? { required } : {}), ...(description ? { description } : {}) });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const orNull = <T extends object>(schema: T) => ({ ...schema, nullable: true });

const query = (name: string, description: string, example?: unknown) => ({ name, in: 'query', required: false, description, schema: { type: 'string', ...(example === undefined ? {} : { example }) } });
const PATHS: Record<string, object> = {
  warehouse: { name: 'warehouse', in: 'path', required: true, description: 'รหัสคลัง', schema: { type: 'string', example: 'BKK1' } },
  ref: { name: 'ref', in: 'path', required: true, description: 'เลขเอกสารของระบบต้นทาง ถ้ามี / ให้เขียนเป็น %2F', schema: { type: 'string', example: 'SO-0001' } },
  code: { name: 'code', in: 'path', required: true, description: 'เลขที่ใบสั่งซื้อ ถ้ามี / ให้เขียนเป็น %2F', schema: { type: 'string', example: 'PO-0001' } },
};
const LIMIT = (most: number) => query('limit', `จำนวนต่อหน้า ไม่เกิน ${most}`);
const AFTER = query('after', 'ค่า next จากหน้าก่อน');

const json = (schema: object) => ({ content: { 'application/json': { schema } } });
const ERRORS: Record<number, string> = {
  400: 'ข้อมูลที่ส่งมาไม่ถูกต้อง', 401: 'ไม่มีคีย์ คีย์ผิด หรือถูกยกเลิกแล้ว', 403: 'คีย์ไม่มีสิทธิ์นี้', 404: 'ไม่พบคลังหรือเอกสารนี้',
  409: 'ขัดกับสิ่งที่มีอยู่ในคลังตอนนี้ error บอกว่าอะไร', 429: 'เรียกถี่เกินไป รอตาม Retry-After',
};
interface Route { summary: string; description?: string; tag: string; right?: string; open?: boolean; query?: object[]; body?: object; /** The body is a file, not JSON. */ file?: boolean; answer: object; errors?: number[] }
const operation = (path: string, r: Route) => ({
  tags: [r.tag], summary: r.summary, description: [r.description, r.right && `สิทธิ์ของคีย์: ${r.right}`].filter(Boolean).join('\n\n'),
  ...(r.open ? { security: [] } : {}),
  parameters: [...[...path.matchAll(/\{(\w+)\}/g)].map((m) => PATHS[m[1]!]!), ...(r.query ?? [])],
  ...(r.body ? { requestBody: { required: true, ...json(r.body) } } : {}),
  ...(r.file ? { requestBody: { required: true, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } } } : {}),
  responses: {
    200: { description: 'สำเร็จ', ...json(r.answer) },
    ...Object.fromEntries((r.open ? [] : [401, ...(r.right ? [403] : []), ...(r.errors ?? []), 429]).sort().map((s) => [s, { description: ERRORS[s], ...json(ref('Error')) }])),
  },
});

const PRODUCTS = 'products (แก้ข้อมูลสินค้า)', VIEW = 'view (ดูข้อมูลคลัง)', ORDERS = 'orders (เขียนใบเบิก)', PURCHASES = 'purchases (เขียนใบสั่งซื้อ)', RFID = 'rfid (ตรวจด้วย RFID)';
const W = '/api/v1/warehouses/{warehouse}';
const next = orNull(str('ใส่เป็น after เพื่อเอาหน้าถัดไป ว่าง = หมดแล้ว'));

const ROUTES: Record<string, Record<string, Route>> = {
  '/api/v1/health': { get: { tag: 'เริ่มต้น', open: true, summary: 'ลองว่าเรียกถึงระบบหรือไม่ ไม่ต้องใช้คีย์', answer: obj({ ok: flag('') }) } },
  '/api/v1/openapi.json': { get: { tag: 'เริ่มต้น', open: true, summary: 'เอกสารนี้ในรูป OpenAPI นำเข้า Postman ได้', answer: { type: 'object' } } },
  '/api/v1': { get: { tag: 'เริ่มต้น', summary: 'คีย์นี้เป็นของบริษัทไหน และทำอะไรได้',
    answer: obj({ key: str('ชื่อระบบของคีย์'), company: obj({ code: str(''), name: str('') }), rights: list(str('')) }) } },
  '/api/v1/warehouses': { get: { tag: 'เริ่มต้น', summary: 'รหัสคลังทั้งหมด', answer: obj({ warehouses: list(obj({ code: str('', 'BKK1'), name: str(''), site: orNull(str('ไซต์')) })) }) } },
  '/api/v1/products': {
    get: { tag: 'สินค้าและสต็อก', right: VIEW, summary: 'รายการสินค้า', query: [LIMIT(1000), AFTER], answer: obj({ products: list(ref('Product')), next }), errors: [400] },
    post: { tag: 'สินค้าและสต็อก', right: PRODUCTS, summary: 'เพิ่มหรือแก้สินค้า ตาม SKU ครั้งละไม่เกิน 500',
      description: 'บันทึกทั้งชุดหรือไม่บันทึกเลย SKU ที่มีอยู่แล้วจะถูกแก้ ช่องที่ไม่ส่งมาคงค่าเดิม ถ้ามีรายการผิด details บอกว่ารายการไหน (row เริ่มที่ 1)',
      body: obj({ products: list(ref('Product')) }, ['products']), errors: [400, 409],
      answer: obj({ products: list(obj({ sku: str(''), result: { type: 'string', enum: ['created', 'updated', 'unchanged'] } })) }) },
  },
  [`${W}/stock`]: { get: { tag: 'สินค้าและสต็อก', right: VIEW, summary: 'สต็อกคงเหลือราย SKU ของคลังหนึ่ง',
    description: 'มีทุก SKU แม้เหลือ 0 จำนวนเป็นหน่วยนับหลัก ร้านค้าออนไลน์ให้ใช้ available', query: [query('sku', 'เฉพาะ SKU เหล่านี้ คั่นด้วย ,', 'SKU1,SKU2'), LIMIT(1000), AFTER],
    answer: obj({ stock: list(ref('Stock')), next }), errors: [400, 404] } },
  '/api/v1/movements': { get: { tag: 'สินค้าและสต็อก', right: VIEW, summary: 'รายการสต็อกเข้าออกทุกคลัง เรียงจากเก่าไปใหม่ สำหรับระบบบัญชี',
    description: 'เก็บค่า next ไว้ แล้วส่งเป็น after ในครั้งถัดไป จะได้เฉพาะรายการใหม่ ไม่ซ้ำและไม่ตกหล่น รายการออกช้ากว่าจริง 2 นาที',
    query: [query('since', 'เริ่มจากวันนี้ (เวลาไทย) ใช้ครั้งแรกครั้งเดียว', '2027-01-31'), query('after', 'ค่า next จากครั้งก่อน'), LIMIT(1000)],
    answer: obj({ movements: list(ref('Movement')), next: orNull(str('เก็บไว้ใช้เป็น after ครั้งหน้า')), more: flag('ยังมีต่อ เรียกอีกครั้งได้เลย') }), errors: [400] } },
  '/api/v1/files': { post: { tag: 'ไฟล์', right: 'products, orders หรือ purchases ตามชนิดของไฟล์', summary: 'ส่งไฟล์ข้อความจาก ERP ตามรูปแบบไฟล์ที่ตั้งไว้ในหน้า “API Doc”', file: true,
    description: 'body คือเนื้อไฟล์ รับทั้งไฟล์หรือไม่รับเลย ไฟล์ที่ไม่ตรงรูปแบบก็ตอบ 200 โดย status เป็น rejected พร้อมเหตุผล ไฟล์เดิมที่รับแล้วส่งซ้ำได้ ไม่ทำซ้ำ ถ้าได้คำตอบอื่นที่ไม่ใช่ 200 ให้เก็บไฟล์ไว้ส่งใหม่',
    query: [{ ...query('name', 'ชื่อไฟล์รวมนามสกุล', 'PO_20270131.csv'), required: true }, query('size', 'ขนาดไฟล์ (byte) ใช้เมื่อไฟล์ใหญ่เกิน 2 MB และไม่ส่งเนื้อไฟล์มา')],
    answer: obj({
      id: str(''), status: { type: 'string', enum: ['accepted', 'rejected'], description: 'accepted รับแล้ว, rejected ไม่รับและไม่ได้บันทึกอะไร' }, repeated: flag('ไฟล์นี้รับไปแล้วก่อนหน้านี้'),
      name: str(''), kind: orNull(str('products, purchases หรือ orders')), created: num('เพิ่มใหม่กี่รายการหรือกี่ใบ'), updated: num('แก้'), unchanged: num('เหมือนเดิม'),
      problemCount: num('ผิดกี่จุด'), problems: list(obj({ row: orNull(num('แถวในไฟล์ ว่าง = ทั้งไฟล์')), text: str('') }), 'ไม่เกิน 100 จุดแรก'),
    }), errors: [400] } },
  [`${W}/rfid/rounds`]: { post: { tag: 'RFID', right: RFID, summary: 'ส่งผลอ่านหนึ่งรอบจากเครื่องอ่าน RFID ในคลัง',
    description: 'ตัวรับ MQTT (apps/rfid-bridge) เรียกให้เอง ส่ง id เดิมซ้ำได้ ไม่นับซ้ำ ผลอ่านไม่เปลี่ยนสต็อก ระบบเทียบกับสต็อก ณ เวลา endedAt แม้ส่งมาช้า',
    body: obj({
      id: str('UUID ที่ผู้ส่งสร้างต่อรอบ', '7f0c0a52-6f0e-4b62-9a53-1f3f5f1f0c11'), startedAt: str('เริ่มอ่าน', '2027-01-31T09:00:00Z'), endedAt: str('อ่านเสร็จ', '2027-01-31T09:01:00Z'),
      readers: list(obj({
        code: str('ชื่อเครื่องอ่าน เครื่องใหม่ระบบเพิ่มให้เอง', 'FX9600-1'),
        status: { type: 'string', enum: ['ok', 'silent', 'refused'], description: 'ok อ่านได้, silent ไม่ตอบ, refused สั่งเริ่มอ่านไม่ได้' },
        antennas: { type: 'object', description: 'เลขเสา → connected หรือ disconnected ตามที่เครื่องอ่านแจ้ง ไม่ส่งก็ได้' },
        tags: list(obj({ epc: str('ฐานสิบหก', '3005FB63AC1F3681EC880468'), antenna: num('เลขเสา', 1), reads: num('อ่านได้กี่ครั้งในรอบ'), rssi: orNull(num('แรงสุด (dBm)', -39)) }, ['epc', 'antenna']), 'หนึ่งแถวต่อแท็กต่อเสา'),
      }, ['code', 'status'])),
    }, ['id', 'startedAt', 'endedAt', 'readers']), errors: [400, 404],
    answer: obj({ id: str(''), repeated: flag('รอบนี้ส่งมาแล้ว'), tags: num('แท็กที่อ่านได้ ไม่ซ้ำ'), unknown: num('ยังไม่ลงทะเบียน'), different: num('จุดที่ไม่ตรงกับระบบ'), unsure: num('จุดที่อ่านไม่ครบ') }) } },
  [`${W}/orders`]: {
    get: { tag: 'ใบเบิก', right: ORDERS, summary: 'ใบเบิกและสถานะ', query: [query('since', 'สร้างตั้งแต่วันนี้ (เวลาไทย) ไม่ใส่ = 7 วันล่าสุด', '2027-01-31'), LIMIT(200), AFTER],
      answer: obj({ orders: list(ref('Order')), next }), errors: [400, 404] },
    post: { tag: 'ใบเบิก', right: ORDERS, summary: 'ส่งใบเบิก (ออเดอร์) เข้าคลัง',
      description: 'ส่ง ref เดิมซ้ำด้วยเนื้อหาเดิมจะได้ใบเดิมกลับไป ไม่สร้างใบซ้ำ ถ้าไม่ได้รับคำตอบจึงส่งใหม่ได้เลย เนื้อหาต่างจากเดิมจะได้ 409 สต็อกไม่พอก็ส่งได้ คลังจะเห็นว่าขาดอะไร',
      body: ref('OrderInput'), answer: ref('Order'), errors: [400, 404, 409] },
  },
  [`${W}/orders/{ref}`]: {
    get: { tag: 'ใบเบิก', right: ORDERS, summary: 'สถานะ ของที่หยิบจริง และเลขติดตามของใบหนึ่ง', answer: ref('Order'), errors: [404] },
    put: { tag: 'ใบเบิก', right: ORDERS, summary: 'แก้ทั้งใบ ได้ก่อนคลังเริ่มหยิบ', body: ref('OrderInput'), answer: ref('Order'), errors: [400, 404, 409] },
    delete: { tag: 'ใบเบิก', right: ORDERS, summary: 'ยกเลิก ได้ก่อนคลังเริ่มหยิบ', answer: ref('Order'), errors: [404, 409] },
  },
  [`${W}/purchases`]: {
    get: { tag: 'ใบสั่งซื้อ', right: PURCHASES, summary: 'ใบที่ยังเปิดอยู่ทั้งหมด และ 100 ใบล่าสุดที่ปิดแล้ว', answer: obj({ purchases: list(ref('Purchase')) }), errors: [404] },
    post: { tag: 'ใบสั่งซื้อ', right: PURCHASES, summary: 'ส่งใบสั่งซื้อให้คลังรอรับของ', description: 'ส่ง code เดิมซ้ำด้วยเนื้อหาเดิมจะได้ใบเดิมกลับไป เนื้อหาต่างจากเดิมจะได้ 409',
      body: ref('PurchaseInput'), answer: ref('Purchase'), errors: [400, 404, 409] },
  },
  [`${W}/purchases/{code}`]: {
    get: { tag: 'ใบสั่งซื้อ', right: PURCHASES, summary: 'รับแล้วเท่าไร พร้อมรายละเอียดทุกครั้งที่ส่ง', answer: ref('Purchase'), errors: [404] },
    put: { tag: 'ใบสั่งซื้อ', right: PURCHASES, summary: 'แก้ทั้งใบ ลดต่ำกว่าที่รับแล้วไม่ได้', body: ref('PurchaseInput'), answer: ref('Purchase'), errors: [400, 404, 409] },
    delete: { tag: 'ใบสั่งซื้อ', right: PURCHASES, summary: 'ยกเลิก ได้ถ้ายังไม่ได้รับของ', answer: ref('Purchase'), errors: [404, 409] },
  },
};

const orderLine = obj({ sku: str('', 'SKU1'), qty: num('', 2), uom: str('ไม่ใส่ = หน่วยนับหลัก', 'CASE'), lotNo: str('ไม่ใส่ = ให้คลังเลือกตาม FIFO') }, ['sku', 'qty']);
const shipTo = obj({ name: str('ผู้รับ', 'ร้านตัวอย่าง'), address: str('ที่อยู่'), phone: str('โทร') }, [], 'ขึ้นในหน้าแพ็กและบนป้ายจัดส่ง');
const place = orNull(obj({ warehouse: str('รหัสคลัง'), location: str('รหัสช่อง'), condition: { type: 'string', enum: ['good', 'qc_pending', 'damaged', 'on_hold'] } }));
const lot = { lotNo: str(''), expiryDate: orNull(str('', '2027-12-31')) };
const STATUS = { type: 'string', enum: ['open', 'picking', 'picked', 'packed', 'shipped', 'not_shipped', 'cancelled'],
  description: 'open รอหยิบ, picking อยู่ในรอบหยิบ, picked หยิบแล้วรอแพ็ก, packed แพ็กแล้วรอรถ, shipped ส่งออกแล้ว, not_shipped ไม่ต้องส่ง, cancelled ยกเลิก' };

const SCHEMAS = {
  Error: obj({ error: str('บอกว่าผิดอะไร เป็นภาษาไทย'), details: { description: 'รายละเอียดเพิ่ม ถ้ามี' } }, ['error']),
  Product: obj({
    sku: str('', 'SKU1'), name: str('จำเป็นเมื่อเพิ่มใหม่'), category: orNull(str('หมวด')), baseUom: str('หน่วยนับหลัก จำเป็นเมื่อเพิ่มใหม่', 'PCS'), barcode: orNull(str('ของหน่วยนับหลัก')),
    widthMm: orNull(num('กว้าง (มม.)')), depthMm: orNull(num('ลึก (มม.)')), heightMm: orNull(num('สูง (มม.)')), weightKg: orNull(num('น้ำหนัก (กก.)')), maxStackLayers: orNull(num('ซ้อนได้กี่ชั้น')),
    minStock: orNull(num('สต็อกขั้นต่ำ เป็นหน่วยนับหลัก รวมทุกคลัง เหลือต่ำกว่านี้แล้วแจ้งเตือน')),
    lotControl: flag('ต้องใส่ Lot ตอนรับ'), expiryControl: flag('ต้องใส่วันหมดอายุตอนรับ'),
    packs: list(obj({ uom: str('', 'CASE'), factor: num('เท่ากับกี่หน่วยนับหลัก', 12), barcode: orNull(str('')) }), 'หน่วยแพ็ก'),
  }, ['sku']),
  Stock: obj({
    sku: str(''), name: str(''), uom: str('หน่วยนับหลัก'), onHand: num('มีอยู่ในคลังทั้งหมด'), held: num('หยิบไม่ได้: รอตรวจ ชำรุด หมดอายุ หรืออยู่ในช่องที่ปิด'),
    reserved: num('จองไว้ในรอบหยิบ'), waiting: num('อยู่ในใบเบิกที่ยังไม่ได้หยิบ'), available: num('ขายเพิ่มได้ = onHand - held - reserved - waiting ไม่ต่ำกว่า 0'),
  }),
  Movement: obj({
    id: str('ไม่ซ้ำกัน'), at: str('เวลา (UTC)'), type: { type: 'string', enum: ['receive', 'putaway', 'transfer', 'pick', 'adjust', 'count', 'status'], description: 'receive รับเข้า, transfer โอนย้าย, pick เบิก, adjust ปรับยอด, count ยอดตั้งต้น, status เปลี่ยนสภาพ' },
    sku: str(''), qty: num('หน่วยนับหลัก'), uom: str(''), ...lot, from: { ...place, description: 'ว่าง = เข้ามาจากนอกคลัง' }, to: { ...place, description: 'ว่าง = ออกจากคลัง' },
    document: orNull(str('เอกสารในคลัง เช่น PICK-7 หรือเลขใบสั่งซื้อ')), ref: orNull(str('ref ของใบเบิก')), reason: orNull(str('เหตุผลที่ปรับยอด')),
  }),
  OrderInput: obj({ ref: str('เลขเอกสารของคุณ ไม่ซ้ำกันในคลังเดียวกัน ไม่เกิน 60 ตัว (PUT ใช้เลขใน URL)', 'SO-0001'), note: str('หมายเหตุถึงคลัง'), shipTo, lines: list(orderLine) }, ['lines']),
  Order: obj({
    ref: orNull(str('')), status: { ...STATUS, description: `ส่วนที่ช้าที่สุดของใบ ${STATUS.description}` }, note: orNull(str('')), createdAt: str(''), shipTo, lines: list(orderLine, 'ที่ขอเบิก'),
    parts: list(obj({
      no: str('เลขในคลัง', 'PICK-7'), status: STATUS,
      picked: list(obj({ sku: str(''), qty: num('หน่วยนับหลัก'), uom: str(''), lots: list(obj({ ...lot, qty: num('') })) }), 'ที่หยิบจริง'),
      shipment: orNull(obj({ no: str('', 'SHIP-3'), carrier: str('ขนส่ง'), trackingNo: orNull(str('')), trackingUrl: orNull(str('')), shippedAt: str('') })),
    }), 'ปกติมีส่วนเดียว มีมากกว่านั้นเมื่อของขาดและส่วนที่ขาดตามไปทีหลัง'),
  }),
  PurchaseInput: obj({
    code: str('เลขที่ใบสั่งซื้อ (PUT ใช้เลขใน URL)', 'PO-0001'), supplier: str('ผู้ขาย'), expectedDate: str('วันนัดส่ง', '2027-01-31'), inspect: flag('ต้องตรวจ QC ก่อน'), note: str(''),
    lines: list(obj({ sku: str('', 'SKU1'), qty: num('', 10), uom: str('ไม่ใส่ = หน่วยนับหลัก', 'CASE') }, ['sku', 'qty'])),
  }, ['lines']),
  Purchase: obj({
    code: str(''), status: { type: 'string', enum: ['open', 'received', 'closed', 'cancelled'], description: 'open รอรับ, received รับครบ, closed ปิดยอดค้าง, cancelled ยกเลิก' },
    supplier: orNull(str('')), expectedDate: orNull(str('')), inspect: flag(''), note: orNull(str('')), createdAt: str(''), closedAt: orNull(str('')),
    lines: list(obj({ sku: str(''), qty: num('ที่สั่ง'), uom: str(''), baseUom: str('หน่วยของช่องที่เหลือ'), ordered: num('ที่สั่ง'), arrived: num('มาแล้ว'), good: num('ของดี'), waitingQc: num('รับเข้าแบบรอตรวจ QC'), damaged: num('ชำรุดตอนรับ') })),
    deliveries: list(obj({ refDoc: orNull(str('เลขใบส่งของ')), receivedAt: str(''), goods: list(obj({ sku: str(''), qty: num(''), uom: str(''), ...lot, condition: str('') })) }), 'มีเฉพาะเมื่อขอดูทีละใบ'),
  }),
};

export const openApi = (origin: string) => ({
  openapi: '3.0.3',
  info: {
    title: 'AWM API', version: '1',
    description: 'เชื่อม ERP บัญชี และร้านค้าออนไลน์กับคลัง ทุกคำขอส่ง Authorization: Bearer awm_… คีย์สร้างได้ที่หน้า “เชื่อมระบบภายนอก” เรียกได้ไม่เกิน 120 ครั้งต่อนาที',
  },
  servers: [{ url: origin }],
  security: [{ key: [] }],
  components: { securitySchemes: { key: { type: 'http', scheme: 'bearer' } }, schemas: SCHEMAS },
  paths: Object.fromEntries(Object.entries(ROUTES).map(([path, methods]) => [path, Object.fromEntries(Object.entries(methods).map(([m, r]) => [m, operation(path, r)]))])),
});
