// What each role may do: the table on the people page, and at the same time the list the API is held to.
// db/tests/roles.test.ts asks every route as every role, and fails when a route is missing here or lets in anyone below `role`.

export const RIGHTS = [
  { what: 'ดูคลัง 3D ค้นหาของ ดูสินค้าและแผนสำรอง', role: 'viewer', api: [
    'GET /api/warehouses', 'GET /api/sites', 'GET /api/warehouses/:id/elsewhere', 'GET /api/warehouses/:id/scene', 'GET /api/warehouses/:id/search', 'GET /api/warehouses/:id/moved',
    'GET /api/locations/:id', 'GET /api/products', 'GET /api/templates', 'GET /api/warehouses/:id/backup', 'POST /api/warehouses/:id/backup/exported'] },
  { what: 'รับเข้า เบิก โอนย้าย', role: 'operator', api: [
    'POST /api/movements', 'POST /api/warehouses/:id/pick', 'GET /api/warehouses/:id/lots', 'POST /api/warehouses/:id/putaway', 'POST /api/warehouses/:id/empty-cells'] },
  { what: 'รับของตามใบสั่งซื้อ และดูของที่รอตรวจ', role: 'operator', api: [
    'GET /api/warehouses/:id/purchases', 'GET /api/warehouses/:id/purchases/:orderId', 'POST /api/warehouses/:id/purchases/:orderId/receive', 'GET /api/warehouses/:id/quality'] },
  { what: 'เขียน แก้ ยกเลิกใบเบิก และหยิบเป็นรอบ', role: 'operator', api: [
    'GET /api/warehouses/:id/orders', 'POST /api/warehouses/:id/orders', 'GET /api/warehouses/:id/orders/:orderId', 'PUT /api/warehouses/:id/orders/:orderId',
    'DELETE /api/warehouses/:id/orders/:orderId', 'POST /api/warehouses/:id/orders/:orderId/pick', 'GET /api/warehouses/:id/rounds', 'POST /api/warehouses/:id/rounds',
    'DELETE /api/warehouses/:id/rounds/:roundId', 'GET /api/warehouses/:id/rounds/:roundId/zones/:zone', 'POST /api/warehouses/:id/rounds/:roundId/zones/:zone/take',
    'POST /api/warehouses/:id/rounds/:roundId/zones/:zone/pick', 'POST /api/warehouses/:id/rounds/:roundId/zones/:zone/missing'] },
  { what: 'แพ็ก และส่งขึ้นรถ', role: 'operator', api: [
    'GET /api/warehouses/:id/shipping', 'GET /api/warehouses/:id/packings/:orderId', 'PUT /api/warehouses/:id/packings/:orderId', 'POST /api/warehouses/:id/packings/:orderId/reopen',
    'POST /api/warehouses/:id/packings/:orderId/skip', 'POST /api/warehouses/:id/shipments', 'GET /api/warehouses/:id/shipments/:shipmentId', 'PUT /api/warehouses/:id/shipments/:shipmentId',
    'GET /api/carriers'] },
  { what: 'นับของตามใบนับ และนับสต็อกตั้งต้น', role: 'operator', api: [
    'GET /api/warehouses/:id/counts', 'GET /api/warehouses/:id/counts/:countId', 'GET /api/warehouses/:id/counts/:countId/cells/:cellId', 'PUT /api/warehouses/:id/counts/:countId/cells/:cellId',
    'GET /api/warehouses/:id/opening', 'POST /api/warehouses/:id/opening/lines', 'PUT /api/warehouses/:id/opening/counts'] },
  { what: 'ปรับยอด เปิดใบนับ และยืนยันผลนับ', role: 'manager', api: [
    'POST /api/warehouses/:id/adjust', 'GET /api/warehouses/:id/counts/suggest', 'POST /api/warehouses/:id/counts', 'DELETE /api/warehouses/:id/counts/:countId',
    'POST /api/warehouses/:id/counts/:countId/close', 'POST /api/warehouses/:id/counts/:countId/cells/:cellId/recount', 'POST /api/warehouses/:id/opening/import',
    'DELETE /api/warehouses/:id/opening/lines/:lineId', 'POST /api/warehouses/:id/opening/confirm', 'DELETE /api/warehouses/:id/opening'] },
  { what: 'เขียนและปิดใบสั่งซื้อ ตัดสินผล QC', role: 'manager', api: [
    'POST /api/warehouses/:id/purchases', 'PUT /api/warehouses/:id/purchases/:orderId', 'DELETE /api/warehouses/:id/purchases/:orderId',
    'POST /api/warehouses/:id/purchases/:orderId/close', 'POST /api/warehouses/:id/quality'] },
  { what: 'ยกเลิกเที่ยวส่ง และแก้รายชื่อขนส่ง', role: 'manager', api: ['DELETE /api/warehouses/:id/shipments/:shipmentId', 'POST /api/carriers', 'PUT /api/carriers/:id'] },
  { what: 'เพิ่ม แก้ ลบสินค้า และนำเข้าจาก Excel', role: 'manager', api: ['POST /api/products', 'PUT /api/products/:id', 'DELETE /api/products/:id', 'POST /api/products/import'] },
  { what: 'แก้คลัง ไซต์ ผัง แบบช่อง และขนาดช่อง', role: 'manager', api: [
    'POST /api/warehouses', 'POST /api/warehouses/import', 'PUT /api/warehouses/:id', 'PUT /api/sites/:id', 'DELETE /api/sites/:id',
    'POST /api/templates', 'PUT /api/templates/:id', 'DELETE /api/templates/:id', 'GET /api/warehouses/:id/layout', 'PUT /api/warehouses/:id/layout/draft',
    'DELETE /api/warehouses/:id/layout/draft', 'POST /api/warehouses/:id/layout/publish', 'POST /api/warehouses/:id/zones', 'POST /api/capacity', 'GET /api/locations/:id/edit',
    'PATCH /api/locations/:id', 'POST /api/locations/:id/split', 'POST /api/locations/:id/restore', 'POST /api/locations/merge'] },
  { what: 'ดูประวัติการแก้ไข', role: 'manager', api: ['GET /api/history', 'GET /api/history/event'] },
  { what: 'เพิ่มและถอนผู้ใช้ เปลี่ยนสิทธิ์ และดูประวัติสิทธิ์', role: 'admin', api: ['GET /api/members', 'PUT /api/members', 'DELETE /api/members/:userId'] },
];
