// What every AWM page shares: the API client, who is signed in, and small helpers.

export const $ = (sel) => document.querySelector(sel);
export const fmt = (n) => Number(n).toLocaleString('th-TH', { maximumFractionDigits: 2 });
export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

export const ROLES = ['viewer', 'operator', 'manager', 'admin'];
export const ROLE_TH = { viewer: 'ผู้ดู', operator: 'พนักงานคลัง', manager: 'หัวหน้าคลัง', admin: 'ผู้ดูแลระบบ' };

// x-tenant-id = the company picked in the header; the server only accepts one of the person's own companies.
export const COMPANY_KEY = 'awm.company';
export async function api(path, options = {}) {
  const company = localStorage.getItem(COMPANY_KEY);
  const headers = { 'content-type': 'application/json', ...(company ? { 'x-tenant-id': company } : {}) };
  const res = await fetch(path, { headers, ...options });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body.error ?? res.statusText), { details: body.details, status: res.status });
  return body;
}

export function gate(title, text, me) {
  const g = $('#gate');
  g.hidden = false;
  g.querySelector('.card').innerHTML = `<h2>${esc(title)}</h2><p>${esc(text)}</p>
    ${me?.email ? `<p class="muted">เข้าสู่ระบบด้วย ${esc(me.email)}</p>` : ''}
    <p><a href="${esc(me?.logoutUrl ?? '/cdn-cgi/access/logout')}">ออกจากระบบ / ใช้บัญชีอื่น</a></p>`;
}

/** The signed-in person with a company to work in, or null after showing why not. */
export async function signIn() {
  let me;
  try { me = await api('/api/me'); } catch (e) {
    return gate('เข้าสู่ระบบไม่สำเร็จ', e.status === 401 ? 'กรุณาเปิดผ่านลิงก์ที่มีการ login (Cloudflare Access) อีกครั้ง' : e.message), null;
  }
  if (!me.userId) return gate('ยังไม่มีสิทธิ์ใช้งาน', 'บัญชีนี้ login ได้แล้ว แต่ยังไม่ได้ถูกเพิ่มเข้าบริษัทใน AWM แจ้งผู้ดูแลระบบของบริษัทให้เพิ่มอีเมลนี้', me), null;
  if (!me.company) return gate('ยังไม่ได้อยู่ในบริษัทใด', 'แจ้งผู้ดูแลระบบของบริษัทให้เพิ่มอีเมลนี้', me), null;
  return me;
}
