// A Zebra reader that is not there: it takes the commands, answers and sends tag events and heartbeats as Zebra documents them,
// so that everything behind the antenna can be tried without one. What radio does (metal, angles, power) it does not imitate.

import mqtt from 'mqtt';
import { topicsOf } from './zebra.ts';

/** Antenna → the tags below it. */
export type Field = Record<number, string[]>;
export interface FakeOptions {
  /** A real reader in INVENTORY mode reports once a second. */
  everyMs?: number;
  /** Several events in one message, as when the endpoint batches. */
  batched?: boolean;
  /** Commands it refuses. */
  refuses?: string[];
  loose?: number[];
}

export class FakeReader {
  field: Field;
  running = false;
  mode = 'SIMPLE';
  readonly commands: string[] = [];
  #options: FakeOptions;
  #topics: ReturnType<typeof topicsOf>;
  #client: mqtt.MqttClient;
  #timer: NodeJS.Timeout | undefined;
  #eventNum = 0;

  constructor(url: string, topic: string, field: Field, options: FakeOptions = {}, login: mqtt.IClientOptions = {}) {
    [this.field, this.#options, this.#topics] = [field, options, topicsOf(topic)];
    this.#client = mqtt.connect(url, { ...login, protocolVersion: 4 });
    this.#client.on('connect', () => this.#client.subscribe(this.#topics.commands, () => this.heartbeat()));
    this.#client.on('message', (_, message) => this.#obey(JSON.parse(message.toString())));
  }

  #obey({ command, command_id, payload }: { command: string; command_id: string; payload: any }) {
    this.commands.push(command);
    const ok = !this.#options.refuses?.includes(command);
    if (ok && command === 'set_mode') this.mode = payload.type;
    if (ok && command === 'stop') this.#run(false);
    this.#send(this.#topics.answers, { command, command_id, response: ok ? 'success' : 'failure', payload: {} });
    if (ok && command === 'start') this.#run(true);
  }
  #run(on: boolean) {
    clearInterval(this.#timer);
    this.running = on;
    if (!on) return;
    this.heartbeat();
    this.#report();
    this.#timer = setInterval(() => this.#report(), this.#options.everyMs ?? 1000);
  }
  #report() {
    const events = Object.entries(this.field).filter(([port]) => !this.#options.loose?.includes(Number(port))).flatMap(([port, epcs]) => epcs.map((idHex) => ({
      type: this.mode, timestamp: new Date().toISOString(),
      data: {
        eventNum: ++this.#eventNum, format: 'epc', idHex, ...(this.mode === 'SIMPLE' ? {} : { antenna: Number(port), peakRssi: -40 - Math.floor(Math.random() * 25), reads: 1 + Math.floor(Math.random() * 8) }),
      },
    })));
    if (this.#options.batched) this.#send(this.#topics.tags, events); else for (const e of events) this.#send(this.#topics.tags, e);
  }
  heartbeat() {
    const antennas = Object.fromEntries(Object.keys(this.field).map((port) => [port, this.#options.loose?.includes(Number(port)) ? 'disconnected' : 'connected']));
    this.#send(this.#topics.events, {
      type: 'heartbeat', timestamp: new Date().toISOString(), component: 'RG', eventNum: ++this.#eventNum,
      data: { radio_control: { status: 'running', radioActivity: this.running ? 'active' : 'inactive', radioConnection: 'connected', antennas } },
    });
  }
  #send(topic: string, message: object) { this.#client.publish(topic, JSON.stringify(message)); }

  async close() {
    this.#run(false);
    await this.#client.endAsync(true);
  }
}
