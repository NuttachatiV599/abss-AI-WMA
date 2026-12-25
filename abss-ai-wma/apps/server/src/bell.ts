// The bell: everything this person may see and has not looked at yet, refused files first and then what is wrong with the stock.

import { markAlertsSeen, unseenAlerts } from './alerts.ts';
import type { Login, Tx } from './db.ts';
import { httpError } from './errors.ts';
import { listUnseen, markSeen } from './files.ts';

const SHOWN = 50; // of each
const MAX_IDS = 1000;
const NONE = { count: 0, items: [] };

export async function readBell(tx: Tx, me: Login) {
  const may = (right: string) => me.company!.rights.includes(right);
  const files = may('files') ? await listUnseen(tx, me.userId!) : NONE;
  const alerts = may('alerts') ? await unseenAlerts(tx, me.userId!, SHOWN) : NONE;
  return { count: files.count + alerts.count, files: files.items, alerts: alerts.items };
}

/** What the person looked at: ids of `files` and of `alerts`. Answers with what is left. */
export async function markBell(tx: Tx, input: { files?: unknown; alerts?: unknown }, me: Login) {
  const ids = (v: unknown = []) => {
    if (!Array.isArray(v) || v.length > MAX_IDS || !v.every((id) => typeof id === 'string' && id.length <= 200)) throw httpError(400, 'รายการที่ดูแล้วไม่ถูกต้อง');
    return v as string[];
  };
  const [files, alerts] = [ids(input.files), ids(input.alerts)];
  if (files.length > 0) await markSeen(tx, files, me.userId!);
  if (alerts.length > 0) await markAlertsSeen(tx, alerts, me.userId!);
  return readBell(tx, me);
}
