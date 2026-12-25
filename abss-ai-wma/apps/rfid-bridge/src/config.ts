// The settings file of the bridge. See config.example.json.

import { readFileSync } from 'node:fs';
import { DEFAULT_MODE } from './zebra.ts';

export interface ReaderConfig { code: string; topic: string; mode: object }
export interface Config {
  broker: { url: string; username?: string; password?: string; caFile?: string; certFile?: string; keyFile?: string };
  awm: { url: string; warehouse: string; key: string };
  everyMinutes: number;
  readSeconds: number;
  /** Rounds that could not be sent yet wait here. */
  outbox: string;
  readers: ReaderConfig[];
}

const CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

/** `env` may hold what should not stand in a file: AWM_KEY and MQTT_PASSWORD. */
export function readConfig(given: any, env: Record<string, string | undefined> = {}): Config {
  const wrong: string[] = [];
  const need = (ok: unknown, what: string) => { if (!ok) wrong.push(what); };
  const number = (v: unknown, usual: number, least: number, most: number, name: string) => {
    const n = v === undefined ? usual : Number(v);
    need(Number.isFinite(n) && n >= least && n <= most, `${name} ต้องเป็น ${least}-${most}`);
    return n;
  };
  const broker = { ...given?.broker, ...(env.MQTT_PASSWORD ? { password: env.MQTT_PASSWORD } : {}) };
  const awm = { ...given?.awm, ...(env.AWM_KEY ? { key: env.AWM_KEY } : {}) };
  need(/^(mqtts?|wss?):\/\/./.test(broker.url ?? ''), 'broker.url ต้องขึ้นต้นด้วย mqtt:// mqtts:// ws:// หรือ wss://');
  // the key must not travel in the clear, except to this very machine
  need(/^https:\/\/.|^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(awm.url ?? ''), 'awm.url ต้องเป็น https://');
  need(typeof awm.warehouse === 'string' && awm.warehouse, 'ใส่ awm.warehouse (รหัสคลัง)');
  need(/^awm_[\w-]{43}$/.test(awm.key ?? ''), 'ใส่คีย์ที่มีสิทธิ์ RFID ใน awm.key หรือตัวแปร AWM_KEY');

  const list = Array.isArray(given?.readers) ? given.readers : [];
  need(list.length > 0 && list.length <= 20, 'readers ต้องมี 1-20 เครื่อง');
  const readers = list.map((r: any): ReaderConfig => {
    const code = String(r?.code ?? '');
    need(CODE_RE.test(code), `ชื่อเครื่องอ่าน “${code}” ใช้ได้เฉพาะ A-Z 0-9 . _ -`);
    const topic = String(r?.topic ?? `awm/${code}`).replace(/\/+$/, '');
    need(topic && !/[+#]/.test(topic), `${code}: topic ใช้ + หรือ # ไม่ได้`);
    return { code, topic, mode: r?.mode ?? given.mode ?? DEFAULT_MODE };
  });
  need(new Set(readers.map((r: ReaderConfig) => r.code)).size === readers.length && new Set(readers.map((r: ReaderConfig) => r.topic)).size === readers.length, 'ชื่อหรือ topic ของเครื่องอ่านซ้ำกัน');
  const config: Config = {
    broker, awm: { ...awm, url: String(awm.url ?? '').replace(/\/+$/, '') }, readers, outbox: given?.outbox ?? 'outbox',
    // each round wakes the database for minutes; more often than this would use up a free Neon plan before the month ends
    everyMinutes: number(given?.everyMinutes, 60, 15, 1440, 'everyMinutes'),
    readSeconds: number(given?.readSeconds, 60, 1, 600, 'readSeconds'),
  };
  if (wrong.length > 0) throw new Error(`ไฟล์ตั้งค่าไม่ถูกต้อง:\n- ${wrong.join('\n- ')}`);
  return config;
}

export const loadConfig = (path: string): Config => readConfig(JSON.parse(readFileSync(path, 'utf8')), process.env);
