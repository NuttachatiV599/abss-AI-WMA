// Rounds on their way to AWM. Each is written to disk before it is sent and goes only when AWM says it has it, so neither a
// lost connection nor a restart loses one. AWM knows a round by its id: sending it twice does no harm.

import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from './config.ts';
import type { Round } from './round.ts';

const REFUSED = 'refused';
const TIMEOUT = 60_000;

export class Outbox {
  #dir: string;
  #awm: Config['awm'];
  #log: (text: string) => void;
  #busy: Promise<boolean> | null = null;

  constructor(dir: string, awm: Config['awm'], log: (text: string) => void) {
    [this.#dir, this.#awm, this.#log] = [dir, awm, log];
    mkdirSync(join(dir, REFUSED), { recursive: true });
  }

  /** File names begin with the time, so they sort oldest first. */
  waiting(): string[] { return readdirSync(this.#dir).filter((f) => f.endsWith('.json')).sort(); }

  put(round: Round) {
    const name = `${round.endedAt.replace(/[:.]/g, '-')}_${round.id}.json`;
    writeFileSync(join(this.#dir, `${name}.part`), JSON.stringify(round));
    renameSync(join(this.#dir, `${name}.part`), join(this.#dir, name)); // never half a file under its real name
  }

  /** Sends what waits, oldest first, and stops at the first that does not arrive. True when nothing is left. */
  flush(): Promise<boolean> { return this.#busy ??= this.#flush().finally(() => { this.#busy = null; }); }

  async #flush(): Promise<boolean> {
    for (let file = this.waiting()[0]; file; file = this.waiting()[0]) {
      const path = join(this.#dir, file);
      const { done, text } = await this.#send(readFileSync(path, 'utf8'));
      this.#log(text);
      if (done === 'later') return false;
      if (done === 'refused') renameSync(path, join(this.#dir, REFUSED, file)); else rmSync(path);
    }
    return true;
  }

  async #send(body: string): Promise<{ done: 'sent' | 'refused' | 'later'; text: string }> {
    const url = `${this.#awm.url}/api/v1/warehouses/${encodeURIComponent(this.#awm.warehouse)}/rfid/rounds`;
    try {
      const res = await fetch(url, {
        method: 'POST', body, headers: { authorization: `Bearer ${this.#awm.key}`, 'content-type': 'application/json' },
        redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT), // Cloudflare Access answers strangers with its login page
      });
      const answer: any = await res.json().catch(() => null);
      if (res.ok && answer?.id) return { done: 'sent', text: `ส่งรอบแล้ว: อ่านได้ ${answer.tags} แท็ก ไม่ลงทะเบียน ${answer.unknown} · ไม่ตรง ${answer.different} จุด · อ่านไม่ครบ ${answer.unsure} จุด` };
      // only the content itself is hopeless; a wrong key or warehouse can still be put right
      if (res.status === 400 || res.status === 413) return { done: 'refused', text: `AWM ไม่รับรอบนี้ เก็บไว้ใน ${REFUSED}: ${answer?.error ?? res.status}` };
      return { done: 'later', text: `ส่งไม่ได้ จะลองใหม่: ${answer?.error ?? (res.status < 400 ? 'Cloudflare Access ยังไม่เปิดทาง /api/v1' : `HTTP ${res.status}`)}` };
    } catch (e) { return { done: 'later', text: `ส่งไม่ได้ จะลองใหม่: ${(e as Error).message}` }; }
  }
}
