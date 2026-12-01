// The packs linked to a transmitter, and their batteries.
//
// The transmitter names the packs linked to each channel (ID, name, online or not). A pack's
// battery is a property of the pack: it is an ACN device of its own, reached over ShowLink
// through the transmitter. This monitor finds each online pack by its ID in SLP, holds one
// session with it and reads its battery now and then.
//
// This is the vendor software's own route, read from its code: it treats a pack as a device
// with its own ID, found by ordinary discovery, and takes the low-battery alert from the pack's
// BATTERY_BARS. NOT YET RUN AGAINST A PACK: no capture so far has one online, so how a pack is
// advertised through the transmitter is still unobserved.
// Everything here fails quietly: a pack that cannot be found or joined is retried later and
// simply has no battery reading.

import { AcnSession } from '../acn/session.js';
import { DMP } from '../acn/pdu.js';
import { PACK, PACK_BATTERY_TYPES } from './alerts.js';

const noop = () => {};

/** `{ bars, percent, minutes, type }` from a pack's raw replies; a value the pack does not know is left out. */
export function decodeBattery(raw) {
  const out = {};
  const bars = raw[PACK.BATTERY_BARS];
  if (bars?.length === 1 && bars[0] <= 5) out.bars = bars[0];
  const charge = raw[PACK.BATTERY_CHARGE];
  if (charge?.length === 1 && charge[0] <= 100) out.percent = charge[0];
  const mins = raw[PACK.BATTERY_MINUTES];
  if (mins?.length === 2 && mins.readUInt16BE(0) <= 6000) out.minutes = mins.readUInt16BE(0);
  const type = raw[PACK.BATTERY_TYPE];
  if (type?.length === 1 && PACK_BATTERY_TYPES[type[0]]) out.type = PACK_BATTERY_TYPES[type[0]];
  return Object.keys(out).length ? out : null;
}

// the bars are what the alert is built on; the charge and type only add to its wording
const BATTERY_ADDRS = [PACK.BATTERY_BARS, PACK.BATTERY_CHARGE, PACK.BATTERY_TYPE];

export class PackMonitor {
  /**
   * @param {object} options
   * @param {(cidHex: string) => Promise<{ip: string, port: number, cid: Buffer}|null>} options.find
   *   where a pack with this ID answers, from SLP; null when it is not advertised
   * @param {object} [options.session] AcnSession options (ports, timings)
   * @param {number} [options.readEveryMs=60000] how often a pack's battery is read
   * @param {number} [options.retryMs=60000] how long to leave a pack that could not be reached
   * @param {number} [options.maxPacks=16] sessions held at once
   */
  constructor({ find, session = {}, readEveryMs = 60_000, retryMs = 60_000, maxPacks = 16, log = noop }) {
    this.find = find;
    this.sessionOptions = session;
    this.readEveryMs = readEveryMs;
    this.retryMs = retryMs;
    this.maxPacks = maxPacks;
    this.log = log;
    this.packs = new Map(); // cid hex -> { session, battery, readAt, retryAt, busy, why }
    this.closed = false;
  }

  /** Pack ID (hex) -> `{ bars, percent, minutes, type }` for every pack with a reading. */
  batteries() {
    const out = new Map();
    for (const [cid, p] of this.packs) if (p.battery) out.set(cid, p.battery);
    return out;
  }

  /** Why a pack has no reading, for a diagnostic line: 'not advertised', 'no session', … */
  status(cid) {
    const p = this.packs.get(cid);
    return p ? (p.battery ? 'read' : p.why ?? 'pending') : 'unknown';
  }

  /**
   * Tells the monitor which packs are linked and online right now (`[{ cid, name }]`). Packs
   * that left are dropped and their sessions closed; new ones are joined; due ones are read.
   * Returns once this pass is over; it never throws.
   */
  async sync(online) {
    if (this.closed) return;
    const wanted = new Map(online.filter((l) => l.cid).map((l) => [l.cid, l]));
    for (const [cid, p] of this.packs) {
      if (!wanted.has(cid)) {
        this.packs.delete(cid);
        p.session?.close().catch(noop);
      }
    }
    const jobs = [];
    for (const [cid, link] of wanted) {
      let p = this.packs.get(cid);
      if (!p) {
        if (this.packs.size >= this.maxPacks) continue;
        p = { session: null, battery: null, readAt: 0, retryAt: 0, busy: false, why: null, name: link.name };
        this.packs.set(cid, p);
      }
      p.name = link.name;
      if (!p.busy) jobs.push(this.#service(cid, p));
    }
    await Promise.all(jobs);
  }

  async #service(cid, p) {
    const now = Date.now();
    p.busy = true;
    try {
      if (!p.session?.ready) {
        if (now < p.retryAt) return;
        p.retryAt = now + this.retryMs;
        p.session = null;
        const where = await this.find(cid);
        if (this.closed || !this.packs.has(cid)) return;
        if (!where) {
          this.#why(cid, p, 'not advertised');
          return;
        }
        const session = new AcnSession({ host: where.ip, port: where.port, deviceCid: where.cid, log: noop, ...this.sessionOptions });
        session.on('error', noop);
        session.on('close', () => {
          if (p.session === session) p.session = null;
        });
        // a pushed battery change (the pack sends it to anyone who has read it)
        session.on('dmp', (prop) => {
          if (prop.vector !== DMP.EVENT || !BATTERY_ADDRS.includes(prop.addr)) return;
          const merged = decodeBattery({ ...p.raw, [prop.addr]: prop.value });
          if (merged) {
            p.raw = { ...p.raw, [prop.addr]: prop.value };
            p.battery = merged;
          }
        });
        try {
          await session.open();
        } catch (err) {
          this.#why(cid, p, `no session (${String(err?.message ?? err).slice(0, 80)})`);
          await session.close().catch(noop);
          return;
        }
        if (this.closed || !this.packs.has(cid)) {
          await session.close().catch(noop);
          return;
        }
        p.session = session;
        p.readAt = 0;
      }
      if (now - p.readAt < this.readEveryMs) return;
      p.readAt = now;
      const { replies } = await p.session.getMany(BATTERY_ADDRS, { concurrency: 2 });
      const raw = {};
      for (const [addr, reply] of replies) if (reply.vector === DMP.GET_REPLY) raw[addr] = reply.value;
      const battery = decodeBattery(raw);
      if (battery) {
        if (!p.battery) this.log('info', `pack "${p.name ?? cid}": battery ${JSON.stringify(battery)}`);
        p.raw = raw;
        p.battery = battery;
        p.why = null;
      } else {
        this.#why(cid, p, replies.size ? 'no battery values' : 'no answer');
      }
    } catch (err) {
      this.#why(cid, p, `error (${String(err?.message ?? err).slice(0, 80)})`);
    } finally {
      p.busy = false;
    }
  }

  #why(cid, p, why) {
    if (p.why !== why) this.log('info', `pack "${p.name ?? cid}": battery not read: ${why}`);
    p.why = why;
  }

  async close() {
    this.closed = true;
    const sessions = [...this.packs.values()].map((p) => p.session).filter(Boolean);
    this.packs.clear();
    await Promise.all(sessions.map((s) => s.close().catch(noop)));
  }
}
