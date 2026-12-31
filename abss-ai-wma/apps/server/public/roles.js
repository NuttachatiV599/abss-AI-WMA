// What people may do. This one list is the check boxes on the people page, the menu and buttons each person sees,
// and what the API is held to (src/routes.ts names a right per route; db/tests/roles.test.ts asks every route).
//
// A role is a set of defaults. A person's own ticks are kept only as differences from their role (memberships.allow
// and .deny), so a right added here later reaches everyone through their role.
// `role` is the lowest role that has the right by default. `locked` follows the role alone and cannot be ticked:
// everyone looks, and only an admin manages people (the database insists on that too).
// `api` names the routes a right opens; a route under several rights opens with any one of them.

export const ROLES = ['viewer', 'operator', 'manager', 'admin'];
export const ROLE_TH = { viewer: 'ผู้ดู', operator: 'พนักงานคลัง', manager: 'หัวหน้าคลัง', admin: 'ผู้ดูแลระบบ' };

const W = '/api/warehouses/:id';
const READ_ORDERS = [`GET ${W}/lots`, `GET ${W}/orders`, `GET ${W}/orders/:orderId`, `GET ${W}/rounds`];
const ORDER_ERROR = `PUT ${W}/orders/:orderId/error`;
const READ_PURCHASES = [`GET ${W}/purchases`, `GET ${W}/purchases/:orderId`];
const READ_SHIPPING = [`GET ${W}/shipping`, `GET ${W}/shipments/:shipmentId`, 'GET /api/carriers'];
const SAP = ['GET /api/import/sap', 'POST /api/import/sap'];
const BELL = ['GET /api/notifications', 'POST /api/notifications/seen'];
const READ_COUNTS = [`GET ${W}/counts`, `GET ${W}/counts/:countId`, `GET ${W}/opening`];

export const RIGHTS = [
  { group: 'งานหน้าคลัง', id: 'view', role: 'viewer', locked: true, name: 'ดูข้อมูลคลัง', what: 'คลัง 3D ค้นหาของ สินค้า และแผนสำรอง', api: [
    'GET /api/warehouses', 'GET /api/sites', `GET ${W}/elsewhere`, `GET ${W}/scene`, `GET ${W}/heat`, `GET ${W}/search`, `GET ${W}/moved`,
    'GET /api/locations/:id', 'GET /api/products', 'GET /api/templates', `GET ${W}/backup`, `POST ${W}/backup/exported`] },
  { group: 'งานหน้าคลัง', id: 'receive', role: 'operator', name: 'รับของเข้า', what: 'รับเข้าช่อง และรับตามใบสั่งซื้อ', api: [
    'POST /api/movements', `POST ${W}/putaway`, ...READ_PURCHASES, `POST ${W}/purchases/:orderId/receive`, `GET ${W}/quality`] },
  { group: 'งานหน้าคลัง', id: 'pick', role: 'operator', name: 'หยิบของออก', what: 'เบิกทีละรายการ หยิบตามใบเบิก และเปิดรอบหยิบ', api: [
    'POST /api/movements', `POST ${W}/pick`, ...READ_ORDERS, `POST ${W}/orders/:orderId/pick`, `POST ${W}/rounds`, `DELETE ${W}/rounds/:roundId`,
    `GET ${W}/rounds/:roundId/zones/:zone`, `POST ${W}/rounds/:roundId/zones/:zone/take`, `POST ${W}/rounds/:roundId/zones/:zone/pick`, `POST ${W}/rounds/:roundId/zones/:zone/missing`, ORDER_ERROR] },
  { group: 'งานหน้าคลัง', id: 'transfer', role: 'operator', name: 'โอนย้ายระหว่างช่อง', what: 'รวมถึงย้ายไปคลังอื่นในไซต์เดียวกัน', api: ['POST /api/movements', `POST ${W}/empty-cells`] },
  { group: 'งานหน้าคลัง', id: 'orders', role: 'operator', name: 'เขียนใบเบิก', what: 'สร้าง แก้ และยกเลิกใบเบิก', api: [
    ...SAP, ...READ_ORDERS, `POST ${W}/orders`, `PUT ${W}/orders/:orderId`, `DELETE ${W}/orders/:orderId`, ORDER_ERROR] },
  { group: 'งานหน้าคลัง', id: 'ship', role: 'operator', name: 'แพ็กและส่งขึ้นรถ', what: 'แพ็ก พิมพ์ป้าย ส่งขึ้นรถ และใส่เลขติดตาม', api: [
    ...READ_SHIPPING, `GET ${W}/packings/:orderId`, `PUT ${W}/packings/:orderId`, `POST ${W}/packings/:orderId/reopen`, `POST ${W}/packings/:orderId/skip`,
    `POST ${W}/shipments`, `PUT ${W}/shipments/:shipmentId`, ORDER_ERROR] },
  { group: 'งานหน้าคลัง', id: 'count', role: 'operator', name: 'นับของ', what: 'นับตามใบนับ และนับสต็อกตั้งต้น', api: [
    ...READ_COUNTS, `GET ${W}/counts/:countId/cells/:cellId`, `PUT ${W}/counts/:countId/cells/:cellId`, `POST ${W}/opening/lines`, `PUT ${W}/opening/counts`] },
  { group: 'งานหัวหน้า', id: 'adjust', role: 'manager', name: 'ปรับยอดสต็อก', what: 'แก้ยอดในช่องพร้อมเหตุผล', api: [`POST ${W}/adjust`] },
  { group: 'งานหัวหน้า', id: 'count_manage', role: 'manager', name: 'คุมการนับสต็อก', what: 'เปิดใบนับ ดูผลต่าง ปิดใบนับแล้วปรับยอด และนำเข้าสต็อกตั้งต้น', api: [
    ...READ_COUNTS, `GET ${W}/counts/suggest`, `POST ${W}/counts`, `DELETE ${W}/counts/:countId`, `POST ${W}/counts/:countId/close`, `POST ${W}/counts/:countId/cells/:cellId/recount`,
    `POST ${W}/opening/import`, `DELETE ${W}/opening/lines/:lineId`, `POST ${W}/opening/confirm`, `DELETE ${W}/opening`] },
  { group: 'งานหัวหน้า', id: 'rfid', role: 'manager', name: 'ตรวจด้วย RFID', what: 'ดูผลอ่าน ตั้งเสาอากาศ และลงทะเบียนแท็ก', api: [
    `GET ${W}/rfid`, `GET ${W}/rfid/rounds/:roundId`, `POST ${W}/rfid/readers`, `PUT ${W}/rfid/readers/:readerId`, `DELETE ${W}/rfid/readers/:readerId`,
    'GET /api/rfid/tags', 'POST /api/rfid/tags', 'POST /api/rfid/tags/remove'] },
  { group: 'งานหัวหน้า', id: 'purchases', role: 'manager', name: 'เขียนใบสั่งซื้อ', what: 'สร้าง แก้ ยกเลิก และปิดยอดค้าง', api: [
    ...SAP, ...READ_PURCHASES, `POST ${W}/purchases`, `PUT ${W}/purchases/:orderId`, `DELETE ${W}/purchases/:orderId`, `POST ${W}/purchases/:orderId/close`] },
  { group: 'งานหัวหน้า', id: 'quality', role: 'manager', name: 'ตัดสินผล QC', what: 'ให้ผ่าน ไม่ผ่าน และกักของไม่ให้เบิก', api: [`GET ${W}/quality`, `POST ${W}/quality`] },
  { group: 'งานหัวหน้า', id: 'ship_manage', role: 'manager', name: 'คุมงานจัดส่ง', what: 'ยกเลิกเที่ยวส่ง และแก้รายชื่อขนส่ง', api: [
    ...READ_SHIPPING, `DELETE ${W}/shipments/:shipmentId`, 'POST /api/carriers', 'PUT /api/carriers/:id'] },
  { group: 'งานหัวหน้า', id: 'kpi', role: 'manager', name: 'ดู Dashboard', what: 'ความแม่นยำ ความเร็วหยิบ และการใช้พื้นที่ ดาวน์โหลดเป็น Excel และ PDF', api: [`GET ${W}/kpi`] },
  { group: 'งานหัวหน้า', id: 'alerts', role: 'manager', name: 'ดูแจ้งเตือนสต็อก', what: 'กระดิ่งแจ้งของต่ำกว่าขั้นต่ำ ใกล้หมดอายุ และช่องที่น้ำหนักเกิน', api: ['GET /api/alerts', ...BELL] },
  { group: 'ตั้งค่าและตรวจสอบ', id: 'products', role: 'manager', name: 'แก้ข้อมูลสินค้า', what: 'เพิ่ม แก้ ลบ นำเข้าจาก Excel และตั้งค่าแจ้งเตือนสต็อก', api: ['PUT /api/alert-settings', 'POST /api/products', 'PUT /api/products/:id', 'DELETE /api/products/:id', 'POST /api/products/import', ...SAP] },
  { group: 'ตั้งค่าและตรวจสอบ', id: 'layout', role: 'manager', name: 'แก้คลังและผัง', what: 'คลัง ไซต์ ผัง 2D แบบช่อง ขนาดช่อง และปิดช่อง', api: [
    'POST /api/warehouses', 'POST /api/warehouses/import', `PUT ${W}`, 'PUT /api/sites/:id', 'DELETE /api/sites/:id',
    'POST /api/templates', 'PUT /api/templates/:id', 'DELETE /api/templates/:id', `GET ${W}/layout`, `PUT ${W}/layout/draft`,
    `DELETE ${W}/layout/draft`, `POST ${W}/layout/publish`, `POST ${W}/zones`, 'POST /api/capacity', 'GET /api/locations/:id/edit',
    'PATCH /api/locations/:id', 'POST /api/locations/:id/split', 'POST /api/locations/:id/restore', 'POST /api/locations/merge'] },
  { group: 'ตั้งค่าและตรวจสอบ', id: 'history', role: 'manager', name: 'ดูประวัติการแก้ไข', what: 'ใครทำอะไร เมื่อไร และดาวน์โหลดเป็น Excel', api: ['GET /api/history', 'GET /api/history/event'] },
  { group: 'ตั้งค่าและตรวจสอบ', id: 'files', role: 'manager', name: 'ดูไฟล์ที่ส่งเข้ามา', what: 'กระดิ่งแจ้งเตือนไฟล์ที่ไม่รับ และส่งไฟล์เอง', api: [
    'GET /api/files', 'POST /api/files', 'GET /api/files/:id', ...BELL, 'GET /api/file-settings'] },
  { group: 'ตั้งค่าและตรวจสอบ', id: 'people', role: 'admin', locked: true, name: 'จัดการผู้ใช้และสิทธิ์', what: 'รวมถึงคีย์ของระบบภายนอกและรูปแบบไฟล์ เฉพาะผู้ดูแลระบบ', api: [
    'GET /api/members', 'PUT /api/members', 'DELETE /api/members/:userId', 'GET /api/keys', 'POST /api/keys', 'DELETE /api/keys/:id', 'GET /api/file-settings', 'PUT /api/file-settings'] },
];

/** The rights a key of an outside system can have (src/public-api.ts, and a CHECK in the database). */
export const KEY_RIGHTS = ['view', 'products', 'orders', 'purchases', 'rfid'];

const byRole = (right, role) => ROLES.indexOf(role) >= ROLES.indexOf(right.role);
export const defaultsOf = (role) => RIGHTS.filter((r) => byRole(r, role)).map((r) => r.id);

/** Everything a person may do: their role's defaults, less `deny`, plus `allow`. */
export const rightsOf = ({ role, allow, deny }) => RIGHTS
  .filter((r) => (byRole(r, role) ? r.locked || !deny.includes(r.id) : !r.locked && allow.includes(r.id))).map((r) => r.id);

/** The other way round: what to keep about someone of this role who should have exactly `rights`. */
export const differences = (role, rights) => {
  const free = RIGHTS.filter((r) => !r.locked);
  return {
    allow: free.filter((r) => !byRole(r, role) && rights.includes(r.id)).map((r) => r.id),
    deny: free.filter((r) => byRole(r, role) && !rights.includes(r.id)).map((r) => r.id),
  };
};

export const nameOf = (id) => RIGHTS.find((r) => r.id === id)?.name ?? id;
