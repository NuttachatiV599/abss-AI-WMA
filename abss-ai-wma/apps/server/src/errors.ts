/** An error the API answers with: status, a message a person can act on, and details for the page. */
export function httpError(statusCode: number, message: string, details?: unknown) {
  return Object.assign(new Error(message), { statusCode, details });
}

// Database errors become answers a person can act on.
const PG_STATUS: Record<string, number> = { '23514': 409, '23505': 409, '23503': 400, '22P02': 400, '42501': 403, '23502': 400 };
const PG_MESSAGE: [RegExp, string][] = [
  [/^insufficient free stock/, 'สต็อกที่ว่างให้เบิกไม่พอ (Lot / สถานะต้องตรงกัน)'],
  [/^location .* is not active \((\w+)\)/, 'ช่องนี้ไม่ได้เปิดใช้งาน ($1)'],
  [/^location (\S+) is under an opening count/, 'ช่อง $1 อยู่ในใบนับสต็อกตั้งต้น ยืนยันยอดก่อนจึงรับของเข้าได้'],
  [/purchase_orders_live_code/, 'มีใบสั่งซื้อเลขนี้อยู่แล้วในคลังนี้'],
  [/opening_counts_(one_open|warehouse_id_no_key)/, 'มีคนอื่นเพิ่งเริ่มใบนับของคลังนี้ โหลดหน้าใหม่'],
  [/cycle_count_cells_one_open/, 'มีช่องที่คนอื่นเพิ่งเปิดใบนับไป โหลดหน้าใหม่'],
  [/^unknown unit (\S+)/, 'สินค้านี้ไม่มีหน่วย $1'],
  [/layouts_one_draft/, 'มีคนอื่นเพิ่งสร้างร่างของคลังนี้ โหลดหน้าใหม่'],
  [/api_keys_live_name/, 'มีคีย์ชื่อนี้อยู่แล้ว ใช้ชื่ออื่น หรือยกเลิกคีย์เดิมก่อน'],
  [/carriers_tenant_id_name_key/, 'มีขนส่งชื่อนี้อยู่แล้ว'],
  [/sites_tenant_id_name_key/, 'มีไซต์ชื่อนี้อยู่แล้ว'],
  [/^location .* is in a warehouse of another site/, 'ช่องปลายทางไม่ได้อยู่ในไซต์เดียวกัน'],
  [/warehouses_tenant_id_code_key/, 'มีรหัสคลังนี้อยู่แล้วในบริษัท'],
  [/products_tenant_id_sku_key/, 'มี SKU นี้อยู่แล้ว'],
  [/product_uoms_barcode_key/, 'บาร์โค้ดนี้ใช้อยู่แล้วกับสินค้าอื่น'],
  [/zones_warehouse_id_code_key/, 'มีรหัสโซนนี้อยู่แล้ว'],
  [/(rack_templates|location_profiles)_tenant_id_code_key/, 'มีรหัสแบบช่องนี้อยู่แล้ว'],
  [/locations_live_code/, 'มีรหัส Location นี้อยู่แล้ว'],
  [/^last admin of the company/, 'ต้องมีผู้ดูแลระบบอย่างน้อย 1 คนในบริษัท'],
  [/tenants_code_key/, 'มีรหัสบริษัทนี้อยู่แล้ว'],
  [/admin role required/, 'ต้องเป็นผู้ดูแลระบบ'],
];
function translate(message: string): string {
  for (const [re, thai] of PG_MESSAGE) {
    const m = re.exec(message);
    if (m) return thai.replace(/\$(\d)/g, (_, i) => m[Number(i)] ?? '');
  }
  return message;
}

/** Any error as an answer: the status, and words for a person. What nobody can act on is a 500 and says no more. */
export function explain(err: any): { status: number; message: string } {
  const status: number = err.statusCode ?? PG_STATUS[err.code] ?? 500;
  return { status, message: status >= 500 ? 'internal error' : translate(String(err.message)) };
}
