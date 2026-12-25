// node apps/rfid-bridge/src/simulate.ts config.json [tags.json]
// Stands in for every reader of the settings file, on its broker. tags.json says what lies where:
//   { "FX9600-1": { "1": ["3005FB63AC1F3681EC880001", …], "2": […] } }
// Without it each reader has four antennas with six made-up tags each.

import { readFileSync } from 'node:fs';
import { loadConfig } from './config.ts';
import { FakeReader, type Field } from './simulator.ts';

const [path, tagsPath] = process.argv.slice(2);
if (!path) { console.error('ใช้: node apps/rfid-bridge/src/simulate.ts config.json [tags.json]'); process.exit(2); }
const config = loadConfig(path);
const given: Record<string, Field> = tagsPath ? JSON.parse(readFileSync(tagsPath, 'utf8')) : {};
const madeUp = (reader: number): Field => Object.fromEntries([1, 2, 3, 4].map((port) => [port,
  Array.from({ length: 6 }, (_, i) => `E280FA4E${[reader + 1, port, i + 1].map((n) => String(n).padStart(4, '0')).join('')}`)]));

const { url, username, password } = config.broker;
const file = (p?: string) => (p ? readFileSync(p) : undefined);
const readers = config.readers.map((r, i) => new FakeReader(url, r.topic, given[r.code] ?? madeUp(i), {}, {
  username, password, ca: file(config.broker.caFile), cert: file(config.broker.certFile), key: file(config.broker.keyFile) }));
console.log(`เครื่องอ่านจำลอง ${config.readers.map((r) => r.code).join(', ')} รอคำสั่งบน ${url}  (Ctrl+C เพื่อหยุด)`);
process.once('SIGINT', () => Promise.all(readers.map((r) => r.close())).then(() => process.exit(0)));
