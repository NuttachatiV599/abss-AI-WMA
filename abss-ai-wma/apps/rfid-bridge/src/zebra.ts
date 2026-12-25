// How a Zebra fixed reader (FX9600, FX7500, ATR7000) with IoT Connector talks MQTT. From Zebra's documentation:
//   topics, set per endpoint on the reader   https://zebradevs.github.io/rfid-ziotc-docs/other_cloud_support/MQTT/index.html
//   commands and responses                   https://zebradevs.github.io/rfid-ziotc-docs/schemas/raw_mqtt_payloads/index.html
//   tag data events                          https://zebradevs.github.io/rfid-ziotc-docs/schemas/tag_data_events/index.html
//   management events (heartbeat)            https://zebradevs.github.io/rfid-ziotc-docs/schemas/async_event_schema/index.html

/** The four topics of a reader, named as in Zebra's own examples: <base>/tevents, /mevents, /cmds and /rsp. */
export const topicsOf = (base: string) => ({ tags: `${base}/tevents`, events: `${base}/mevents`, commands: `${base}/cmds`, answers: `${base}/rsp` });

export type Command = 'start' | 'stop' | 'set_mode';
/** The reader answers with the same command_id. */
export const command = (name: Command, id: string, payload: object = {}) => JSON.stringify({ command: name, command_id: id, payload });

/** Reports every tag once a second, with the antenna, the signal and the number of reads. SIMPLE mode leaves the antenna out. */
export const DEFAULT_MODE = { type: 'INVENTORY' };

export interface TagRead { epc: string; antenna: number | null; reads: number; rssi: number | null }

const EPC_RE = /^[0-9A-F]{8,128}$/;
const parse = (message: string): any => { try { return JSON.parse(message); } catch { return null; } };
const several = (v: any): any[] => (Array.isArray(v) ? v : [v]).filter((e) => e !== null && typeof e === 'object');

/** The tags in one message: a single event, or a list when the endpoint batches. What is no tag event gives none. */
export function readTags(message: string): TagRead[] {
  return several(parse(message)).flatMap((event) => several(event.data)).flatMap((d): TagRead[] => {
    const epc = String(d.idHex ?? '').toUpperCase();
    if (!EPC_RE.test(epc)) return [];
    return [{
      epc, antenna: Number.isInteger(d.antenna) && d.antenna > 0 ? d.antenna : null,
      reads: Number.isInteger(d.reads) && d.reads > 0 ? d.reads : 1, rssi: Number.isFinite(d.peakRssi) ? d.peakRssi : null,
    }];
  });
}

/** Which ports have an antenna, from a heartbeat: { "1": "connected" }. Null for any other event. */
export function readAntennas(message: string): Record<string, string> | null {
  const event = parse(message);
  const antennas = event?.type === 'heartbeat' ? event.data?.radio_control?.antennas : null;
  return antennas && typeof antennas === 'object' ? antennas : null;
}

export function readAnswer(message: string): { id: string; ok: boolean; payload: unknown } | null {
  const answer = parse(message);
  return typeof answer?.command_id === 'string' ? { id: answer.command_id, ok: answer.response === 'success', payload: answer.payload } : null;
}
