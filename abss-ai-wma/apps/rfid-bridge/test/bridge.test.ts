// The whole way on one machine: a broker, readers that are not there, the bridge, and something that answers like AWM.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { createServer as createTcp } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Aedes } from 'aedes';
import { Bridge } from '../src/bridge.ts';
import { readConfig } from '../src/config.ts';
import { Tally } from '../src/round.ts';
import { FakeReader, type FakeOptions, type Field } from '../src/simulator.ts';
import { readAnswer, readAntennas, readTags } from '../src/zebra.ts';

const KEY = `awm_${'k'.repeat(43)}`;
const tag = (n: number) => `E280FA4E${String(n).padStart(16, '0')}`;
let broker: Aedes, tcp: ReturnType<typeof createTcp>, awm: Server, mqttUrl: string, awmUrl: string;
let received: { path: string; auth: string; body: any }[] = [];
let reply: { status: number; body: string } = { status: 200, body: '' };
const outbox = mkdtempSync(join(tmpdir(), 'awm-rfid-test-'));
const closing: { close(): Promise<void> }[] = [];

before(async () => {
  broker = await Aedes.createBroker();
  tcp = createTcp(broker.handle);
  awm = createServer((req, res) => {
    const parts: Buffer[] = [];
    req.on('data', (d) => parts.push(d)).on('end', () => {
      const body = JSON.parse(Buffer.concat(parts).toString());
      received.push({ path: req.url!, auth: req.headers.authorization!, body });
      res.writeHead(reply.status).end(reply.body || JSON.stringify({ id: body.id, tags: 0, unknown: 0, different: 0, unsure: 0 }));
    });
  });
  const listen = (server: { listen(port: number, host: string, then: () => void): unknown; address(): unknown }) =>
    new Promise<number>((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
  mqttUrl = `mqtt://127.0.0.1:${await listen(tcp)}`;
  awmUrl = `http://127.0.0.1:${await listen(awm)}`;
});
after(async () => {
  for (const c of closing) await c.close();
  await new Promise<void>((r) => broker.close(() => r()));
  tcp.close();
  awm.close();
  rmSync(outbox, { recursive: true });
});

const settings = (codes: string[], extra = {}) => ({ broker: { url: mqttUrl }, awm: { url: awmUrl, warehouse: 'BKK1', key: KEY }, readSeconds: 1, outbox, readers: codes.map((code) => ({ code })), ...extra });
async function start(readers: Record<string, [Field, FakeOptions?] | null>) {
  const fakes = Object.entries(readers).flatMap(([code, r]) => (r ? [new FakeReader(mqttUrl, `awm/${code}`, r[0], { everyMs: 200, ...r[1] })] : []));
  const log: string[] = [];
  const bridge = new Bridge(readConfig(settings(Object.keys(readers))), { log: (t) => log.push(t), answerWithin: 400 });
  closing.push(bridge, ...fakes);
  await bridge.ready();
  await sleep(200);
  return { bridge, fakes, log };
}

test('what Zebra documents is read: one event, a batch, a heartbeat, an answer; anything else is nothing', () => {
  const event = { type: 'INVENTORY', timestamp: '2019-08-24T14:15:22Z', data: { CRC: 'b06a', PC: '3000', antenna: 1, channel: 911.75, eventNum: 1, format: 'epc', idHex: '3005fb63ac1f3681ec880468', peakRssi: -39, phase: 0, reads: 3 } };
  const read = { epc: '3005FB63AC1F3681EC880468', antenna: 1, reads: 3, rssi: -39 };
  assert.deepEqual(readTags(JSON.stringify(event)), [read]);
  assert.deepEqual(readTags(JSON.stringify([event, event])), [read, read]);
  assert.deepEqual(readTags(JSON.stringify({ type: 'SIMPLE', data: { idHex: '3005fb63ac1f3681ec880468' } })), [{ epc: read.epc, antenna: null, reads: 1, rssi: null }]);
  for (const junk of ['', 'x', 'null', '[]', '[null]', '{}', '{"data":null}', '{"data":{"idHex":"zz"}}']) assert.deepEqual(readTags(junk), [], junk);
  assert.deepEqual(readAntennas('{"type":"heartbeat","data":{"radio_control":{"antennas":{"1":"connected","2":"disconnected"}}}}'), { 1: 'connected', 2: 'disconnected' });
  assert.equal(readAntennas('{"type":"error","data":{}}'), null);
  assert.deepEqual(readAnswer('{"command":"start","command_id":"7","response":"failure","payload":{}}'), { id: '7', ok: false, payload: {} });
});

test('reads add up per tag and antenna, with the strongest signal', () => {
  const tally = new Tally();
  tally.add([{ epc: 'B', antenna: 2, reads: 1, rssi: -60 }, { epc: 'B', antenna: 2, reads: 4, rssi: -50 }, { epc: 'B', antenna: 1, reads: 1, rssi: null }, { epc: 'A', antenna: null, reads: 1, rssi: null }]);
  assert.deepEqual(tally.tags, [{ epc: 'B', antenna: 1, reads: 1, rssi: null }, { epc: 'B', antenna: 2, reads: 5, rssi: -50 }]);
  assert.deepEqual([tally.heard, tally.withoutAntenna], [true, 1]);
});

test('settings are checked before anything runs, and secrets can come from outside the file', () => {
  const good = settings(['R1']);
  assert.deepEqual(readConfig(good).readers, [{ code: 'R1', topic: 'awm/R1', mode: { type: 'INVENTORY' } }]);
  assert.equal(readConfig(good).everyMinutes, 60);
  assert.equal(readConfig({ ...good, awm: { ...good.awm, key: undefined } }, { AWM_KEY: KEY }).awm.key, KEY);
  for (const [bad, why] of [
    [{ ...good, awm: { ...good.awm, url: 'http://awm.example.com' } }, /https/], [{ ...good, awm: { ...good.awm, key: 'x' } }, /คีย์/], [{ ...good, everyMinutes: 5 }, /everyMinutes/],
    [{ ...good, readers: [] }, /readers/], [settings(['R1', 'R1']), /ซ้ำ/], [{ ...good, readers: [{ code: 'R1', topic: 'awm/#' }] }, /topic/], [{ ...good, broker: { url: 'localhost' } }, /broker/], [null, /broker/],
  ] as const) assert.throws(() => readConfig(bad), why);
});

test('a round: readers are told to read, stopped again, and what they saw reaches AWM once', async () => {
  received = [];
  const { bridge, fakes } = await start({ R1: [{ 1: [tag(1), tag(2)], 2: [tag(2)] }], R2: [{ 1: [tag(3)] }, { batched: true, loose: [] }] });
  const round = await bridge.readRound();
  assert.deepEqual(round.readers.map((r) => [r.code, r.status, r.tags.map((t) => [t.epc, t.antenna])]),
    [['R1', 'ok', [[tag(1), 1], [tag(2), 1], [tag(2), 2]]], ['R2', 'ok', [[tag(3), 1]]]]);
  assert.ok(round.readers[0]!.tags.every((t) => t.reads >= 3 && t.rssi! <= -40));
  assert.deepEqual(round.readers[0]!.antennas, { 1: 'connected', 2: 'connected' });
  assert.deepEqual(fakes[0]!.commands, ['stop', 'set_mode', 'start', 'stop']);
  assert.deepEqual([fakes[0]!.running, fakes[0]!.mode], [false, 'INVENTORY']);
  assert.equal(received.length, 0, 'reading is one thing, sending another');
  assert.ok(await bridge.outbox.flush());
  assert.deepEqual(received.map((r) => [r.path, r.auth, r.body]), [['/api/v1/warehouses/BKK1/rfid/rounds', `Bearer ${KEY}`, JSON.parse(JSON.stringify(round))]]);
  assert.deepEqual(bridge.outbox.waiting(), []);
});

test('readers that are away, refuse, see nothing or lost an antenna are told apart', async () => {
  const { bridge } = await start({ GONE: null, NO: [{ 1: [tag(1)] }, { refuses: ['start'] }], EMPTY: [{ 1: [] }], LOOSE: [{ 1: [tag(1)], 2: [tag(2)] }, { loose: [2] }] });
  const { readers } = await bridge.readRound();
  assert.deepEqual(readers.map((r) => [r.code, r.status, r.tags.length]), [['GONE', 'silent', 0], ['NO', 'refused', 0], ['EMPTY', 'ok', 0], ['LOOSE', 'ok', 1]]);
  assert.equal(readers[3]!.antennas[2], 'disconnected');
  await bridge.outbox.flush();
});

test('what does not arrive waits on disk, in order, also for the next bridge; only a round AWM cannot read is put aside', async () => {
  const { bridge, log } = await start({ R9: [{ 1: [tag(9)] }] });
  for (const [status, body] of [[503, ''], [401, '{"error":"คีย์ไม่ถูกต้อง"}'], [302, ''], [200, '<html>login</html>']] as const) {
    reply = { status, body: body || ' ' };
    if (bridge.outbox.waiting().length === 0) await bridge.readRound();
    assert.equal(await bridge.outbox.flush(), false, String(status));
    assert.equal(bridge.outbox.waiting().length, 1);
  }
  assert.match(log.at(-1)!, /Cloudflare Access/);
  const second = await bridge.readRound();
  const { bridge: next } = await start({ R9: null });
  received = [];
  reply = { status: 200, body: '' };
  assert.ok(await next.outbox.flush());
  assert.equal(received.length, 2);
  assert.equal(received[1]!.body.id, second.id);

  await bridge.readRound();
  reply = { status: 400, body: '{"error":"ไม่ได้"}' };
  assert.ok(await bridge.outbox.flush());
  assert.equal(readdirSync(join(outbox, 'refused')).length, 1);
  reply = { status: 200, body: '' };
});
