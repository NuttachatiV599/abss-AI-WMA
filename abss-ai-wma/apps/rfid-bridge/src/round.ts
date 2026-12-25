// One round of reading: thousands of reads become one line per tag and antenna.

import { randomUUID } from 'node:crypto';
import type { TagRead } from './zebra.ts';

/** ok: it read, also when there was nothing to read. silent: no answer. refused: it answered that it cannot start. */
export type Status = 'ok' | 'silent' | 'refused';
export interface RoundReader { code: string; status: Status; antennas: Record<string, string>; tags: { epc: string; antenna: number; reads: number; rssi: number | null }[] }
/** The body of POST /api/v1/warehouses/:warehouse/rfid/rounds. */
export interface Round { id: string; startedAt: string; endedAt: string; readers: RoundReader[] }

export class Tally {
  #tags = new Map<string, { epc: string; antenna: number; reads: number; rssi: number | null }>();
  /** Any tag event came in, so the reader is reading whatever it answered. */
  heard = false;
  /** Reads without an antenna cannot be placed. */
  withoutAntenna = 0;

  /** An event that comes twice, as after a lost connection, only counts as more reads. */
  add(reads: TagRead[]) {
    for (const { epc, antenna, reads: n, rssi } of reads) {
      this.heard = true;
      if (antenna === null) { this.withoutAntenna++; continue; }
      const key = `${antenna}:${epc}`, at = this.#tags.get(key);
      if (!at) this.#tags.set(key, { epc, antenna, reads: n, rssi });
      else {
        at.reads += n;
        if (rssi !== null && (at.rssi === null || rssi > at.rssi)) at.rssi = rssi;
      }
    }
  }
  get tags() { return [...this.#tags.values()].sort((a, b) => a.antenna - b.antenna || a.epc.localeCompare(b.epc)); }
}

export const makeRound = (startedAt: Date, endedAt: Date, readers: RoundReader[]): Round =>
  ({ id: randomUUID(), startedAt: startedAt.toISOString(), endedAt: endedAt.toISOString(), readers });
