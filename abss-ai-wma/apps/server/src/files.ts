// Files an ERP drops in a shared folder. A small program at the customer's side (public/awm-files.ps1) sends each one here;
// file-format.ts says whether it looks as it must, and this takes in what is in it: all of the file, or nothing.
// A refused file is not an error of the request: it is written down with its problems, and rings the bell of everyone who
// may see files until they have looked at it.

import type { Tx } from './db.ts';
import { explain, httpError } from './errors.ts';
import { blank, date, text } from './fields.ts';
import {
  DEFAULT_SETTINGS, ENCODINGS, EXTENSIONS, FILE_KINDS, KIND_IDS, MAX_FILE_BYTES, SEPARATORS,
  matchName, parseFile, readRows, readSettings, type FileKind, type FileRow, type FileSettings, type Problem,
} from './file-format.ts';
import { lineReader } from './goods.ts';
import { importProducts, type SheetRow } from './products.ts';
import { syncOrder, syncPurchase, type Synced } from './public-api.ts';
import { audit } from './rows.ts';
import { nameOf } from '../public/roles.js';

export interface SentFile { name: unknown; bytes: Uint8Array; /** As the sender says, when the content was left out for being too big. */ size: number }
/** The rights that let a file in: the one named like its kind. */
export const FILE_RIGHTS: string[] = KIND_IDS;

const MAX_DOCUMENTS = 200;
const MAX_PROBLEMS = 100;
const FILES_SHOWN = 200;

type Tally = Record<Synced['result'], number>;
class Refused extends Error {
  problems: Problem[];
  constructor(problems: Problem[]) { super('refused'); this.problems = problems; }
}

const RECEIPT = `f.id, f.name, f.kind, f.status, f.created, f.updated, f.unchanged, f.problem_count AS "problemCount", f.size_bytes AS size, f.sent_by AS "sentBy", f.received_at AS "receivedAt"`;

// ───────────────────────────── taking one in ─────────────────────────────

export async function receiveFile(tx: Tx, sent: SentFile, by: { actor: string; rights: string[] }) {
  const name = text(String(sent.name ?? '').split(/[\\/]/).at(-1), 'ชื่อไฟล์', 200)!;
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', sent.bytes as Uint8Array<ArrayBuffer>));
  const sha256 = [...digest].map((b) => b.toString(16).padStart(2, '0')).join('');
  // One file at a time per company: what a later file says must not be overtaken by an earlier one.
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('awm.files:' || current_tenant()::text, 0))");
  // Sent again because the answer got lost: taking it in now could undo what came after it.
  const known = (await tx.query(`SELECT ${RECEIPT} FROM file_receipts f WHERE name = $1 AND sha256 = $2 AND status = 'accepted'`, [name, sha256])).rows[0];
  if (known) return { ...known, problems: [], repeated: true };

  const { settings } = await getSettings(tx);
  const { kind, problems: wrongName } = matchName(name, settings);
  let tally: Tally = { created: 0, updated: 0, unchanged: 0 };
  let problems: Problem[] = [];
  await tx.query('SAVEPOINT file');
  try {
    if (wrongName.length > 0 || !kind) throw new Refused(wrongName);
    if (!by.rights.includes(kind)) throw new Refused([{ row: null, text: `ผู้ส่งไม่มีสิทธิ์ “${nameOf(kind)}”` }]);
    if (sent.size > MAX_FILE_BYTES) throw new Refused([{ row: null, text: `ไฟล์ใหญ่ ${(sent.size / 1024 / 1024).toFixed(1)} MB รับได้ไม่เกิน ${MAX_FILE_BYTES / 1024 / 1024} MB` }]);
    const parsed = parseFile(sent.bytes, kind, settings.formats[kind]);
    if (parsed.problems.length > 0) throw new Refused(parsed.problems);
    tally = kind === 'products' ? await takeProducts(tx, parsed.rows, by.actor) : await takeDocuments(tx, kind, parsed.rows, settings, by.actor);
  } catch (err: any) {
    // Lost connections, deadlocks and the like are nobody's file: the sender tries again.
    if (!(err instanceof Refused) && explain(err).status >= 500) throw err;
    await tx.query('ROLLBACK TO SAVEPOINT file');
    problems = err instanceof Refused ? err.problems : [{ row: null, text: explain(err).message }];
    problems.sort((a, b) => (a.row ?? 0) - (b.row ?? 0));
  }

  const receipt = (await tx.query(
    `INSERT INTO file_receipts AS f (name, sha256, size_bytes, kind, status, created, updated, unchanged, problems, problem_count, sent_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     ON CONFLICT (tenant_id, name, sha256) DO UPDATE SET size_bytes = EXCLUDED.size_bytes, kind = EXCLUDED.kind, status = EXCLUDED.status, created = EXCLUDED.created, updated = EXCLUDED.updated,
       unchanged = EXCLUDED.unchanged, problems = EXCLUDED.problems, problem_count = EXCLUDED.problem_count, sent_by = EXCLUDED.sent_by, received_at = now()
     RETURNING ${RECEIPT}, problems`,
    [name, sha256, Math.min(sent.size, 2 ** 31 - 1), kind, problems.length > 0 ? 'rejected' : 'accepted', tally.created, tally.updated, tally.unchanged,
      JSON.stringify(problems.slice(0, MAX_PROBLEMS)), problems.length, by.actor])).rows[0];
  // refused once more: news again, also for those who saw the first time
  await tx.query('DELETE FROM file_views WHERE receipt_id = $1', [receipt.id]);
  return { ...receipt, repeated: false };
}

async function takeProducts(tx: Tx, rows: FileRow[], actor: string): Promise<Tally> {
  const sheet = rows.map(({ row, values }): SheetRow => ({ row, ...values }));
  const { rows: results } = await importProducts(tx, { rows: sheet }, actor);
  const bad = results.filter((r) => r.action === 'error');
  if (bad.length > 0) throw new Refused(bad.map((r) => ({ row: r.row, text: `${r.sku}: ${r.error}` })));
  await importProducts(tx, { rows: sheet, save: true }, actor);
  const count = (action: string) => results.filter((r) => r.action === action).length;
  return { created: count('create'), updated: count('update'), unchanged: count('same') };
}

async function takeDocuments(tx: Tx, kind: DocumentKind, rows: FileRow[], settings: FileSettings, actor: string): Promise<Tally> {
  const { documents, loose } = await readDocuments(tx, kind, rows, settings);
  const refuseIfAny = () => {
    const problems = [...loose, ...documents.flatMap((d) => d.problems)];
    if (problems.length > 0) throw new Refused(problems);
  };
  if (documents.length > MAX_DOCUMENTS) loose.push({ row: null, text: `มี ${documents.length} ใบ รับได้ไฟล์ละไม่เกิน ${MAX_DOCUMENTS} ใบ` });
  refuseIfAny();
  const tally: Tally = { created: 0, updated: 0, unchanged: 0 };
  for (const doc of documents) {
    const done = await writeDocument(tx, kind, doc, actor);
    if (done) tally[done.result] += 1;
  }
  refuseIfAny();
  return tally;
}

type DocumentKind = Exclude<FileKind, 'products'>;
interface Document { row: number; warehouse: string; number: string; rows: FileRow[]; problems: Problem[] }

/** The rows as documents, each with what is wrong with its own rows. `loose`: rows that belong to no document or no warehouse. */
async function readDocuments(tx: Tx, kind: DocumentKind, rows: FileRow[], settings: FileSettings): Promise<{ documents: Document[]; loose: Problem[] }> {
  const warehouses = new Map((await tx.query('SELECT id, code FROM warehouses')).rows.map((w) => [w.code as string, w.id as string]));
  const line = await lineReader(tx, rows.map((r) => r.values));
  const documents = new Map<string, Document>();
  const loose: Problem[] = [];
  for (const { row, values } of rows) {
    const said = values.warehouse?.toUpperCase();
    const code = said ? settings.plants[said] ?? said : settings.warehouse;
    const warehouse = code && warehouses.get(code);
    if (!warehouse) loose.push({ row, text: !code ? 'ไฟล์ไม่บอกคลัง และยังไม่ได้ตั้งคลังสำหรับไฟล์ที่ไม่ระบุ' : `ไม่พบคลัง ${code}${code === said ? ' ถ้าเป็นรหัสโรงงาน ให้จับคู่กับคลังในการตั้งค่า' : ''}` });
    const key = JSON.stringify([warehouse, values.document?.toUpperCase()]);
    let doc = documents.get(key);
    if (!doc) {
      doc = { row, warehouse: warehouse || '', number: values.document ?? '', rows: [], problems: [] };
      if (warehouse && values.document) documents.set(key, doc);
    }
    doc.rows.push({ row, values });
    const problems = warehouse && values.document ? doc.problems : loose;
    for (const check of [() => { line(values); }, () => { values.expectedDate = date(values.expectedDate, FILE_KINDS.purchases.fields.find((f) => f.id === 'expectedDate')!.name) ?? ''; }]) {
      try { check(); } catch (err) {
        const { status, message } = explain(err);
        if (status >= 500) throw err;
        problems.push({ row, text: !values.sku || message.includes(values.sku) ? message : `${values.sku}: ${message}` });
      }
    }
  }
  return { documents: [...documents.values()], loose };
}

/** Makes the document, or brings the one there up to date. Refused: undone, and why is added to its problems. */
async function writeDocument(tx: Tx, kind: DocumentKind, doc: Document, actor: string): Promise<Synced | null> {
  const first = (field: string) => doc.rows.map((r) => r.values[field]).find((v) => !blank(v)) ?? null;
  const lines = doc.rows.map(({ values: { sku, qty, uom, lotNo } }) => ({ sku, qty, uom, lotNo }));
  await tx.query('SAVEPOINT document');
  try {
    return kind === 'purchases'
      // the first day anything on it is due
      ? await syncPurchase(tx, doc.warehouse, { code: doc.number, supplier: first('supplier'), expectedDate: doc.rows.map((r) => r.values.expectedDate).filter((d) => d).sort()[0] ?? null, lines }, actor)
      : await syncOrder(tx, doc.warehouse, { ref: doc.number, shipTo: { name: first('shipName'), address: first('shipAddress'), phone: first('shipPhone') }, lines }, actor);
  } catch (err) {
    const { status, message } = explain(err);
    if (status >= 500) throw err;
    await tx.query('ROLLBACK TO SAVEPOINT document');
    doc.problems.push({ row: doc.row, text: message.includes(doc.number) ? message : `${doc.number}: ${message}` });
    return null;
  }
}

// ───────────────────────────── by hand ─────────────────────────────

/** What one product or document of a file would do, or did. `rows`: where it is in the file. */
interface Verdict { label: string; detail: string; action: 'create' | 'update' | 'same' | 'error'; rows: number[]; removed: string[]; problems: Problem[] }
const ACTION = { created: 'create', updated: 'update', unchanged: 'same' } as const;

/**
 * Rows from a file a person exported and matched to our fields themselves. Without `save` it is all done and undone again, to say
 * what each product or document would do. Saving is all or nothing for what is sent: the page leaves out what is wrong.
 */
export async function importByHand(tx: Tx, input: { kind?: unknown; rows?: unknown; decimal?: unknown; save?: unknown }, by: { actor: string; rights: string[] }): Promise<{ items: Verdict[]; loose: Problem[] }> {
  const kind = KIND_IDS.find((k) => k === input.kind);
  if (!kind) throw httpError(400, 'เลือกชนิดของไฟล์');
  if (!by.rights.includes(kind)) throw httpError(403, `บัญชีนี้ไม่มีสิทธิ์ “${nameOf(kind)}” ให้ผู้ดูแลระบบเปิดให้`);
  const save = input.save === true;
  const { rows, problems } = readRows(input.rows, kind, input.decimal);
  const items: Verdict[] = [];
  let loose: Problem[] = [];
  const badRows = (own: number[]) => problems.filter((p) => own.includes(p.row!));

  await tx.query('SAVEPOINT by_hand');
  if (kind === 'products') {
    const wrong = new Map(problems.map((p) => [p.row, p]));
    const sheet = rows.filter((r) => !wrong.has(r.row)).map(({ row, values }): SheetRow => ({ row, ...values }));
    const verdicts = new Map(sheet.length === 0 ? [] : (await importProducts(tx, { rows: sheet }, by.actor)).rows.map((r) => [r.row, r]));
    for (const { row, values } of rows) {
      const r = verdicts.get(row);
      items.push({ label: values.sku ?? '', detail: values.name ?? '', action: r?.action ?? 'error', rows: [row], removed: [], problems: r?.error ? [{ row, text: r.error }] : badRows([row]) });
    }
    if (save && items.every((i) => i.action !== 'error')) await importProducts(tx, { rows: sheet, save: true }, by.actor);
  } else {
    const read = await readDocuments(tx, kind, rows, { ...DEFAULT_SETTINGS, plants: {} });
    if (read.documents.length > MAX_DOCUMENTS) throw httpError(400, `ส่งได้ครั้งละไม่เกิน ${MAX_DOCUMENTS} ใบ`);
    const mine = new Set(read.documents.flatMap((d) => d.rows.map((r) => r.row)));
    // a row can be named twice: what was unreadable, and what follows from it being missing
    const once = (list: Problem[]) => list.filter((p, i) => list.findIndex((o) => o.row === p.row) === i);
    loose = once([...problems.filter((p) => !mine.has(p.row!)), ...read.loose]);
    for (const doc of read.documents) {
      const own = doc.rows.map((r) => r.row);
      doc.problems = once([...badRows(own), ...doc.problems]);
      const done = doc.problems.length > 0 ? null : await writeDocument(tx, kind, doc, by.actor);
      const who = doc.rows.map((r) => r.values[kind === 'purchases' ? 'supplier' : 'shipName']).find((v) => v);
      items.push({ label: doc.number, detail: [who, `${own.length} รายการ`].filter(Boolean).join(' · '), action: done ? ACTION[done.result] : 'error', rows: own, removed: done?.removed ?? [], problems: doc.problems });
    }
  }
  if (!save) await tx.query('ROLLBACK TO SAVEPOINT by_hand');
  else if (loose.length > 0 || items.some((i) => i.action === 'error')) throw httpError(409, 'มีบางอย่างเปลี่ยนไปหลังจากตรวจ ยังไม่ได้บันทึก ตรวจใหม่อีกครั้ง');
  return { items, loose };
}

/** What the page needs to match a file: which plant is which warehouse, as set for files. */
export const importOptions = async (tx: Tx) => ({ plants: (await getSettings(tx)).settings.plants });

// ───────────────────────────── what came, and the bell ─────────────────────────────

const SEEN = 'EXISTS (SELECT 1 FROM file_views v WHERE v.receipt_id = f.id AND v.user_id = $1) AS seen';

export async function listFiles(tx: Tx, userId: string) {
  return { files: (await tx.query(`SELECT ${RECEIPT}, ${SEEN} FROM file_receipts f ORDER BY f.received_at DESC, f.id LIMIT ${FILES_SHOWN}`, [userId])).rows };
}

export async function getFile(tx: Tx, id: string, userId: string) {
  const file = (await tx.query(`SELECT ${RECEIPT}, ${SEEN}, f.problems FROM file_receipts f WHERE f.id = $2`, [userId, id])).rows[0];
  if (!file) throw httpError(404, 'ไม่พบไฟล์นี้');
  return file;
}

/** Refused files this person has not looked at, newest first; `count` is all of them. */
export async function listUnseen(tx: Tx, userId: string) {
  const { rows } = await tx.query(
    `SELECT f.id, f.name, f.problem_count AS "problemCount", f.problems -> 0 AS problem, f.received_at AS "receivedAt", (count(*) OVER ())::int AS total
       FROM file_receipts f WHERE f.status = 'rejected' AND NOT EXISTS (SELECT 1 FROM file_views v WHERE v.receipt_id = f.id AND v.user_id = $1)
      ORDER BY f.received_at DESC, f.id LIMIT 50`, [userId]);
  return { count: rows[0]?.total ?? 0, items: rows.map(({ total: _, ...item }) => item) };
}

/** `ids`: what the person looked at. Answers with what is left. */
export async function markSeen(tx: Tx, input: { ids?: unknown }, userId: string) {
  const { ids } = input;
  if (!Array.isArray(ids) || ids.length > FILES_SHOWN || !ids.every((id) => typeof id === 'string')) throw httpError(400, 'ใส่ ids');
  await tx.query(
    `INSERT INTO file_views (receipt_id, user_id) SELECT id, $2 FROM file_receipts WHERE id = ANY($1::uuid[]) AND status = 'rejected' ON CONFLICT DO NOTHING`, [ids, userId]);
  return listUnseen(tx, userId);
}

// ───────────────────────────── what a file must look like ─────────────────────────────

/** The settings, and what can be chosen in them. */
export async function getSettings(tx: Tx) {
  const settings: FileSettings = (await tx.query('SELECT settings FROM file_settings')).rows[0]?.settings ?? DEFAULT_SETTINGS;
  return { settings, kinds: FILE_KINDS, extensions: EXTENSIONS, separators: SEPARATORS, encodings: ENCODINGS };
}

export async function saveSettings(tx: Tx, input: unknown, actor: string) {
  const after = readSettings(input);
  const known = new Set((await tx.query('SELECT code FROM warehouses')).rows.map((w) => w.code));
  for (const code of [after.warehouse, ...Object.values(after.plants)]) if (code && !known.has(code)) throw httpError(400, `ไม่พบคลัง ${code}`);
  const { settings: before } = await getSettings(tx);
  const id = (await tx.query('INSERT INTO file_settings (settings) VALUES ($1) ON CONFLICT (tenant_id) DO UPDATE SET settings = EXCLUDED.settings RETURNING tenant_id', [JSON.stringify(after)])).rows[0].tenant_id;
  await audit(tx, 'file_settings', id, 'edit', inWords(before), inWords(after), actor);
  return getSettings(tx);
}

/** One line per format, for the history. */
function inWords({ formats, plants, warehouse }: FileSettings) {
  const file = (kind: FileKind) => {
    const f = formats[kind];
    return f.on ? `${f.prefix}*.${f.extension} คั่นด้วย ${f.separator === '\t' ? 'Tab' : f.separator} ${ENCODINGS[f.encoding]} ทศนิยม ${f.decimal} คอลัมน์ ${FILE_KINDS[kind].fields.flatMap(({ id }) => f.columns[id] ?? []).join(' ')}` : 'ไม่รับ';
  };
  return {
    productsFile: file('products'), purchasesFile: file('purchases'), ordersFile: file('orders'),
    plants: Object.keys(plants).sort().map((plant) => `${plant} = ${plants[plant]}`).join(', '), usualWarehouse: warehouse,
  };
}
