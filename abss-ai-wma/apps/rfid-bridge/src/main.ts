// node apps/rfid-bridge/src/main.ts config.json          rounds until it is stopped
// node apps/rfid-bridge/src/main.ts config.json --once    one round now, sent, and done
// node apps/rfid-bridge/src/main.ts config.json --print   one round now, shown and kept from AWM: for trying antennas out

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Bridge } from './bridge.ts';
import { loadConfig, type Config } from './config.ts';

const [path, option] = process.argv.slice(2);
if (!path || (option && !['--once', '--print'].includes(option))) {
  console.error('ใช้: node apps/rfid-bridge/src/main.ts config.json [--once | --print]');
  process.exit(2);
}
let config: Config;
try { config = loadConfig(path); } catch (e) { console.error((e as Error).message); process.exit(1); }
if (option === '--print') config.outbox = mkdtempSync(join(tmpdir(), 'awm-rfid-'));

const bridge = new Bridge(config);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => bridge.close().then(() => process.exit(0)));
await bridge.ready();
if (option) {
  const round = await bridge.readRound();
  if (option === '--print') console.log(JSON.stringify(round, null, 1));
  const sent = option === '--print' || await bridge.outbox.flush();
  await bridge.close();
  process.exit(sent ? 0 : 1);
}
await bridge.run();
