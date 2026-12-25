// Between the MQTT broker and AWM: every so often it lets all readers read for a while, and sends what they saw as one round.
// The readers are silent in between. AWM is only asked once a round, so its database can sleep.

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import mqtt from 'mqtt';
import type { Config, ReaderConfig } from './config.ts';
import { Outbox } from './outbox.ts';
import { Tally, makeRound, type Round, type RoundReader } from './round.ts';
import { command, readAnswer, readAntennas, readTags, topicsOf, type Command } from './zebra.ts';

const LOOK_EVERY = 5000; // for a new round in the outbox
const RETRY_FIRST = 60_000, RETRY_MOST = 15 * 60_000;
const HEARTBEAT_COUNTS = 60 * 60_000; // an older one says nothing about the antennas now

interface Heard { config: ReaderConfig; topics: ReturnType<typeof topicsOf>; tally: Tally | null; antennas: Record<string, string>; antennasAt: number }
type Answer = 'ok' | 'refused' | 'silent';

export class Bridge {
  readonly outbox: Outbox;
  #config: Config;
  #log: (text: string) => void;
  #answerWithin: number;
  #client: mqtt.MqttClient;
  #readers: Heard[];
  #waiting = new Map<string, (answer: Answer) => void>();
  #stop = new AbortController();

  constructor(config: Config, { log = console.log, answerWithin = 10_000 }: { log?: (text: string) => void; answerWithin?: number } = {}) {
    this.#config = config;
    this.#log = (text) => log(`${new Date().toISOString()} ${text}`);
    this.#answerWithin = answerWithin;
    this.outbox = new Outbox(config.outbox, config.awm, this.#log);
    this.#readers = config.readers.map((r) => ({ config: r, topics: topicsOf(r.topic), tally: null, antennas: {}, antennasAt: 0 }));
    const { url, caFile, certFile, keyFile, ...login } = config.broker;
    const file = (path?: string) => (path ? readFileSync(path) : undefined);
    this.#client = mqtt.connect(url, {
      ...login, ca: file(caFile), cert: file(certFile), key: file(keyFile), clientId: `awm-bridge-${randomUUID().slice(0, 8)}`,
      protocolVersion: 4, queueQoSZero: false, // 3.1.1, as the readers; and a `start` must not go out late
    });
    this.#client.on('connect', () => {
      this.#log(`ต่อ broker ${url} แล้ว`);
      this.#client.subscribe(this.#readers.flatMap(({ topics }) => [topics.tags, topics.events, topics.answers]), (e) => { if (e) this.#log(`subscribe ไม่ได้: ${e.message}`); });
    });
    this.#client.on('close', () => { if (!this.#stop.signal.aborted) this.#log('broker หลุด กำลังต่อใหม่'); });
    this.#client.on('error', (e) => this.#log(`broker: ${e.message}`));
    this.#client.on('message', (topic, message) => this.#hear(topic, message.toString()));
  }

  #hear(topic: string, message: string) {
    for (const r of this.#readers) {
      if (topic === r.topics.tags) r.tally?.add(readTags(message));
      if (topic === r.topics.events) {
        const antennas = readAntennas(message);
        if (antennas) [r.antennas, r.antennasAt] = [antennas, Date.now()];
      }
      if (topic === r.topics.answers) {
        const answer = readAnswer(message);
        if (!answer) continue;
        if (!answer.ok) this.#log(`${r.config.code} ตอบว่าไม่สำเร็จ: ${JSON.stringify(answer.payload)}`);
        this.#waiting.get(answer.id)?.(answer.ok ? 'ok' : 'refused');
      }
    }
  }

  async #tell(r: Heard, name: Command, payload?: object): Promise<Answer> {
    if (!this.#client.connected) return 'silent';
    const id = randomUUID();
    const answered = new Promise<Answer>((resolve) => this.#waiting.set(id, resolve));
    this.#client.publish(r.topics.commands, command(name, id, payload));
    const timer = new AbortController();
    const answer = await Promise.race([answered, sleep(this.#answerWithin, 'silent' as const, { signal: timer.signal }).catch(() => 'silent' as const)]);
    timer.abort();
    this.#waiting.delete(id);
    return answer;
  }

  /** Reads once with every reader and leaves the round in the outbox. */
  async readRound(): Promise<Round> {
    const startedAt = new Date();
    const answers = await Promise.all(this.#readers.map(async (r) => {
      // it may still run from a round that was cut short; that it was not running is no trouble
      const there = await this.#tell(r, 'stop');
      if (there === 'silent') return 'silent';
      const mode = await this.#tell(r, 'set_mode', r.config.mode);
      if (mode !== 'ok') return mode;
      r.tally = new Tally();
      return this.#tell(r, 'start', { doNotPersistState: true }); // rounds are ours to begin, not the reader's after a restart
    }));
    await sleep(this.#config.readSeconds * 1000, undefined, { signal: this.#stop.signal }).catch(() => {});
    const endedAt = new Date();
    await Promise.all(this.#readers.map((r, i) => (answers[i] === 'silent' && !r.tally?.heard ? null : this.#tell(r, 'stop'))));
    const readers = this.#readers.map((r, i): RoundReader => {
      const { tally } = r;
      r.tally = null;
      if (tally?.withoutAntenna) this.#log(`${r.config.code}: ${tally.withoutAntenna} ครั้งไม่บอกเลขเสา ตั้งโหมดเป็น INVENTORY`);
      return {
        code: r.config.code, status: tally?.heard ? 'ok' : answers[i]!, tags: tally?.tags ?? [],
        antennas: Date.now() - r.antennasAt < HEARTBEAT_COUNTS ? r.antennas : {},
      };
    });
    const round = makeRound(startedAt, endedAt, readers);
    this.outbox.put(round);
    this.#log(`อ่านจบ: ${readers.map((r) => `${r.code} ${r.status === 'ok' ? `${new Set(r.tags.map((t) => t.epc)).size} แท็ก` : r.status === 'silent' ? 'ไม่ตอบ' : 'เริ่มอ่านไม่ได้'}`).join(', ')}`);
    return round;
  }

  /** Resolves once the broker answers, or after a while without it: a round then says that no reader was heard. */
  async ready(within = 10_000) {
    if (!this.#client.connected) await Promise.race([new Promise((r) => this.#client.once('connect', r)), sleep(within)]);
    await sleep(200); // the subscriptions
  }

  /** Rounds until close(), counted from start to start. */
  async run() {
    await Promise.all([this.#reading(), this.#sending()]);
  }
  async #reading() {
    while (!this.#stop.signal.aborted) {
      const next = Date.now() + this.#config.everyMinutes * 60_000;
      await this.readRound();
      await this.#pause(next - Date.now());
    }
  }
  /** What does not arrive is tried again, less and less often. */
  async #sending() {
    let wait = RETRY_FIRST;
    while (!this.#stop.signal.aborted) {
      const sent = this.outbox.waiting().length === 0 || await this.outbox.flush();
      await this.#pause(sent ? LOOK_EVERY : wait);
      wait = sent ? RETRY_FIRST : Math.min(wait * 2, RETRY_MOST);
    }
  }
  #pause = (ms: number) => sleep(Math.max(ms, 0), undefined, { signal: this.#stop.signal }).catch(() => {});

  async close() {
    this.#stop.abort();
    if (this.#client.connected) for (const r of this.#readers) if (r.tally) this.#client.publish(r.topics.commands, command('stop', randomUUID()));
    await this.#client.endAsync();
  }
}
