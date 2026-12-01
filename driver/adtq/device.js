// The ADTQ as a device: discovery by SLP, one held-open ACN session, typed
// accessors for the mapped properties, and a change feed. Everything the
// adapter needs and nothing about SoundBase.

import { EventEmitter } from 'node:events';
import * as P from './properties.js';
import { AcnSession } from '../acn/session.js';
import { onLocalSubnet } from '../netutil.js';
import * as N from './network.js';
import * as AL from './alerts.js';
import { DMP, DMP_FAIL_REASON, dmpPdu } from '../acn/pdu.js';
import { SLP_PORT, describeUacn, slpDiscover } from '../acn/slp.js';
import {
  CHANNEL_COUNT,
  channelList,
  channelsFor,
  CHANNEL_NAME_MAX,
  CHANNEL_PROPS,
  DEVICE_PROPS,
  METER_PROPS,
  OBJ,
  audioModeIndex,
  audioModeLabel,
  chanAddr,
  clampKhz,
  decodeProp,
  encryptionLabel,
  decodeString,
  encodeString,
  encodeU32,
  encodeU8,
  khzToMhz,
  mhzToKhz,
  quantizeKhz,
  txPowerIndex,
  txPowerLabel,
} from './properties.js';

const noop = () => {};

/**
 * Finds the ADTQ at `host`: its control port and — mandatory — its CID.
 * Returns `{ port, cid, cidText, fctn, uacn }`.
 *
 * The request goes to the SLP multicast group as well as to `host`: the real
 * unit only answers the group request (a unicast one is dropped), while a
 * fake on loopback only hears the unicast one. Resolves as soon as `host`
 * has answered; the rest of the segment's replies are ignored.
 */
export async function discoverAdtq(
  host,
  { slpPort = SLP_PORT, multicast = true, attempts = 2, timeoutMs = 3000, log = noop } = {}
) {
  let last = null;
  for (let i = 0; i < attempts; i += 1) {
    const replies = await slpDiscover({
      targets: [host],
      multicast,
      port: slpPort,
      timeoutMs,
      stopWhenTargetsAnswer: true,
      log,
    });
    const reply = replies.find((r) => r.from === host || r.ip === host);
    if (reply) {
      last = reply;
      if (reply.cid) break;
    }
  }
  if (!last) {
    throw new Error(
      `No ACN device answered at ${host}. Check that the ADTQ is powered, that this machine is on ` +
        `the unit's network segment (the lookup is an SLP multicast the unit will not answer by unicast), ` +
        `and that UDP/${slpPort} is not blocked between this machine and the device.`
    );
  }
  if (!last.cid) {
    throw new Error(
      `${host} answered but did not advertise its CID. Without the device's real CID a session ` +
        'request is silently ignored, so nothing can be controlled. Check for a firewall on UDP/8427.'
    );
  }
  return last;
}

export class AdtqDevice extends EventEmitter {
  /**
   * @param {object} options
   * @param {string} options.host
   * @param {number} [options.slpPort=8427]
   * @param {boolean} [options.multicast=true]
   * @param {boolean} [options.unicastSlp=false]
   * @param {object} [options.session] extra AcnSession options (timing overrides)
   * @param {(host: string) => object|null} [options.lookup] a recent SLP reply for the host, if a standing browse has one
   * @param {(level: string, msg: string) => void} [options.log]
   */
  constructor({ host, slpPort = SLP_PORT, multicast = true, unicastSlp = false, session = {}, channels = null, lookup = null, log = noop }) {
    super();
    this.host = host;
    // the channel count is taken from the model the unit advertises, unless given
    this.channelsGiven = channels;
    this.channels = channels ?? CHANNEL_COUNT;
    this.slpPort = slpPort;
    this.multicast = multicast;
    this.unicastSlp = unicastSlp;
    this.sessionOptions = session;
    this.lookup = lookup;
    this.log = log;
    this.identity = null;
    // the unit's band (`G57`): from its advert at connect, then from the band it reports
    this.band = null;
    // the transmission-mode code of the current preset, once read: how many mixes share a carrier
    this.rfModeCode = null;
    // the audio meters the unit pushes once subscribed; see subscribeMeters
    this.lastMeterEventAt = 0;
    this.meterSubs = { asked: 0, rejected: 0 };
    this.fixedProps = {};
    // the byte order of the unit's 4-byte IP addresses, told from its own address in readNetwork
    this.ipLittleEndian = false;
    // the occupied link slots per channel, `{ ch: [{ slot, cid }] }`; see readAlertSources
    this.linkSlots = null;
    this.session = null;
    this.closed = false;
  }

  get connected() {
    return Boolean(this.session?.ready) && !this.closed;
  }

  /** SLP discovery, then the session prologue. Resolves with the identity. */
  async connect() {
    if (this.session) throw new Error('already connected');
    // A standing browse that heard the unit seconds ago already holds its port and CID; asking
    // the segment again per unit makes every Shure device on it answer once per device opened.
    const found = this.lookup?.(this.host) ?? (await discoverAdtq(this.host, { slpPort: this.slpPort, multicast: this.multicast, log: this.log }));
    // an ADTD has two channels; asking it for four leaves reads that are never answered
    this.channels = this.channelsGiven ?? channelsFor(found.fctn);
    this.identity = {
      host: this.host,
      port: found.port,
      cid: found.cid,
      cidText: found.cidText,
      model: found.fctn,
      channels: this.channels,
      // what the unit advertises, whole; `label` and `band` are what it means
      name: found.uacn,
      ...describeUacn(found.uacn),
    };
    if (!onLocalSubnet(this.host)) {
      this.log('warn', `${this.host} was found by SLP but is outside the subnet of every adapter on this machine. ` +
        'If it is on the same network, the subnet masks disagree (the unit on 255.252.0.0 and this computer on a narrower mask, or the reverse); ' +
        'set this adapter to the mask the units use, or the session request will go to the default gateway and never reach the unit.');
    }
    this.band = this.identity.band ?? null;
    this.log('info', `${this.host}: ${found.fctn ?? '?'} "${found.uacn ?? '?'}" port ${found.port} cid ${found.cidText}`);
    const session = new AcnSession({
      host: this.host,
      port: found.port,
      deviceCid: found.cid,
      slpPort: this.slpPort,
      multicast: this.multicast,
      unicastSlp: this.unicastSlp,
      log: this.log,
      ...this.sessionOptions,
    });
    session.on('dmp', (prop) => {
      if (prop.vector === DMP.SUB_REJECT) {
        this.meterSubs.rejected += 1;
        return;
      }
      if (prop.vector !== DMP.EVENT) return;
      const meter = P.decodeMeter(prop.addr, prop.value);
      if (meter) {
        // a subscribed meter: the unit sends these on its own clock, no request needed
        this.lastMeterEventAt = Date.now();
        if (meter.value !== null) this.emit('meter', meter);
        return;
      }
      const net = N.NETWORK_PROP_BY_ADDR.get(prop.addr >>> 0);
      if (net) {
        const value = N.decodeNetwork(net, prop.value, { littleEndian: this.ipLittleEndian });
        if (value !== null) this.emit('change', { channel: null, key: net.key, value });
        return;
      }
      const decoded = decodeProp(prop.addr, prop.value);
      if (decoded && decoded.value !== null) this.emit('change', decoded);
    });
    session.on('leaving', () => this.emit('leaving'));
    session.on('close', () => {
      if (!this.closed) this.emit('dropped');
    });
    session.on('error', (err) => this.emit('error', err));
    this.session = session;
    await session.open();
    // the preset and the band decide which channel carries each mix and what can be tuned: learn
    // them before anything is read or written (two GETs; a refresh keeps them current)
    const [mode, band] = await Promise.all([session.get(P.DEV.RF_MODE_CODE), session.get(P.DEV.BAND)]);
    if (mode?.vector === DMP.GET_REPLY && mode.value.length === 1) this.rfModeCode = mode.value[0];
    const bandText = band?.vector === DMP.GET_REPLY ? decodeString(band.value) : null;
    if (P.bandRangeKhz(bandText)) this.band = bandText.trim().toUpperCase();
    return this.identity;
  }

  async close() {
    this.closed = true;
    const s = this.session;
    this.session = null;
    if (s) await s.close();
  }

  requireSession() {
    if (!this.session?.ready) throw new Error(`no live session with ${this.host}`);
    return this.session;
  }

  // -- reads ---------------------------------------------------------------------------

  /** Every mapped property of one channel; a null field means no answer. */
  async readChannel(channel) {
    const all = await this.readChannels([channel]);
    return all.channels[channel];
  }

  /**
   * All mapped properties of the given channels in one pass.
   * Returns `{ channels: { n: {...} }, unanswered: number, asked: number }`.
   */
  async readChannels(channels = channelList(this.channels)) {
    const session = this.requireSession();
    const addrs = [];
    const plan = new Map();
    for (const ch of channels) {
      for (const prop of CHANNEL_PROPS) {
        const addr = chanAddr(ch, prop.obj);
        addrs.push(addr);
        plan.set(addr, { ch, prop });
      }
    }
    const { replies, unanswered } = await session.getMany(addrs);
    const out = {};
    for (const ch of channels) {
      out[ch] = Object.fromEntries(CHANNEL_PROPS.map((p) => [p.key, null]));
    }
    for (const [addr, reply] of replies) {
      const { ch, prop } = plan.get(addr);
      if (reply.vector === DMP.GET_REPLY) out[ch][prop.key] = prop.decode(reply.value);
    }
    // Wideband presets: several mixes share one RF carrier, whose frequency, group, power and
    // mute they all show. `carrier` names the channel that carrier's RF objects live on; on a
    // carrier, or in a narrowband preset, it is the channel itself.
    //
    // The preset says where the carrier is (`carrierChannel`): mixes are packed onto carriers in
    // order, 4 (or 2) to a carrier whatever the number of frequencies, so every mix shown here
    // is on carrier 1, channel 1. That is taken when the unit answers RF reads on that channel. Otherwise (preset unknown, or the unit lays it out differently) a mix that is
    // refused on RF objects (GET_FAIL, not silence) belongs to the nearest channel below that
    // answers. An ADTD's channels 3-4 are refused on everything and stay empty.
    const answersRf = (ch) => replies.get(chanAddr(ch, OBJ.FREQ_KHZ))?.vector === DMP.GET_REPLY;
    const raw = Object.fromEntries(channels.map((ch) => [ch, { ...out[ch] }]));
    const mixes = P.mixesPerCarrier(this.rfModeCode);
    let nearest = null;
    for (const ch of [...channels].sort((a, b) => a - b)) {
      const expected = P.carrierChannel(ch, mixes);
      const own = answersRf(ch);
      let carrier = null;
      if (out[ch].name !== null && expected !== ch && raw[expected] && answersRf(expected)) carrier = expected;
      else if (own) carrier = ch;
      else if (replies.get(chanAddr(ch, OBJ.FREQ_KHZ))?.vector === DMP.GET_FAIL && nearest !== null && out[ch].name !== null) carrier = nearest;
      if (own) nearest = ch;
      out[ch].carrier = carrier;
      if (carrier !== null && carrier !== ch) for (const prop of CHANNEL_PROPS) if (prop.rf) out[ch][prop.key] = raw[carrier][prop.key];
    }
    return { channels: out, unanswered: unanswered.length, asked: addrs.length };
  }

  /**
   * The audio meters of the given channels, one quick pass with no retry: a
   * meter reading that arrives late is worse than a tick skipped. Returns
   * `{ channels: { n: { afDb, afRDb, afDots, afRDots } }, unanswered, asked }`;
   * a null field means no answer this tick. The dots are `{ bar, peak }`.
   */
  async readMeters(channels = channelList(this.channels), { timeoutMs = 400 } = {}) {
    const session = this.requireSession();
    const addrs = [];
    const plan = new Map();
    for (const ch of channels) {
      for (const prop of METER_PROPS) {
        const addr = chanAddr(ch, prop.obj);
        addrs.push(addr);
        plan.set(addr, { ch, prop });
      }
    }
    const { replies, unanswered } = await session.getMany(addrs, { concurrency: 8, retries: 0, timeoutMs });
    const out = {};
    for (const ch of channels) out[ch] = Object.fromEntries(METER_PROPS.map((p) => [p.key, null]));
    for (const [addr, reply] of replies) {
      const { ch, prop } = plan.get(addr);
      if (reply.vector === DMP.GET_REPLY) out[ch][prop.key] = prop.decode(reply.value);
    }
    return { channels: out, unanswered: unanswered.length, asked: addrs.length };
  }

  /**
   * Asks the unit to push its audio meters: one SUBSCRIBE per meter address, the way the
   * vendor software gets them. The unit then sends each as an EVENT on its own clock (its meter
   * throttle, 100 ms by default), which arrive as `meter` events here; reading them by GET
   * instead costs a request, a reply and an acknowledgement per value, ten times a second.
   * Nothing is awaited: `metersPushed` says whether readings are arriving, and a caller polls
   * (slowly) for as long as they are not.
   */
  subscribeMeters(channels = channelList(this.channels)) {
    const session = this.requireSession();
    this.meterSubs = { asked: 0, rejected: 0 };
    for (const ch of channels) {
      for (const prop of METER_PROPS) {
        session.sendDmp(dmpPdu(DMP.SUBSCRIBE, chanAddr(ch, prop.obj)));
        this.meterSubs.asked += 1;
      }
    }
  }

  /** True while the unit has pushed a meter reading within `withinMs`. */
  metersPushed(withinMs = 1500) {
    return Date.now() - this.lastMeterEventAt < withinMs;
  }

  /**
   * Device-wide properties: `{ encryption, name, … }`. The ones that cannot change during a
   * session (model, serial, band, the preset list, the power table) are read on the first call
   * and answered from that afterwards; `fresh` reads them again.
   */
  async readDevice({ fresh = false } = {}) {
    const session = this.requireSession();
    const out = {};
    for (const prop of DEVICE_PROPS) {
      if (prop.fixed && !fresh && this.fixedProps[prop.key] != null) {
        out[prop.key] = this.fixedProps[prop.key];
        continue;
      }
      const reply = await session.get(prop.addr ?? chanAddr(prop.channel, prop.obj));
      out[prop.key] = reply && reply.vector === DMP.GET_REPLY ? prop.decode(reply.value) : null;
      if (prop.fixed && out[prop.key] != null) this.fixedProps[prop.key] = out[prop.key];
    }
    if (P.bandRangeKhz(out.band)) this.band = out.band.trim().toUpperCase();
    if (out.rfModeCode !== null && out.rfModeCode !== undefined) this.rfModeCode = out.rfModeCode;
    return out;
  }

  async readAll() {
    // the device first: the preset decides which channel carries each mix's RF settings
    const device = await this.readDevice();
    const channels = await this.readChannels();
    return { ...channels, device };
  }

  // -- writes ---------------------------------------------------------------------------
  // Every setter writes, reads back, and reports what the device now holds.
  // `ok` is false when the device did not take the value; `value` is the
  // decoded read-back (null when nothing came back at all). When the device
  // answered the SET with a SET_FAIL, `refused` names the reason (for
  // example 'NOT_WRITABLE'); it is absent otherwise.

  async setMute(channel, muted) {
    const session = this.requireSession();
    const r = await session.set(chanAddr(channel, OBJ.RF_MUTE), encodeU8(muted ? 1 : 0));
    return writeResult(r, r.after && r.after.length === 1 ? r.after[0] === 1 : null);
  }

  /** The ranges the unit can tune in its current preset, `[[loMhz, hiMhz], …]`; null while its band is unknown. */
  tunableRangesMhz() {
    const ranges = P.tunableRangesKhz(this.band, P.mixesPerCarrier(this.rfModeCode));
    return ranges ? ranges.map((r) => r.map(khzToMhz)) : null;
  }

  /**
   * Why `mhz` cannot be tuned in the unit's band and current preset, or null when it can (or
   * when the band is unknown and the unit has to decide). Names the nearest range that works.
   */
  untunableReason(mhz) {
    const khz = clampKhz(quantizeKhz(mhzToKhz(mhz)));
    const mixes = P.mixesPerCarrier(this.rfModeCode);
    if (P.isTunableKhz(this.band, mixes, khz)) return null;
    const [lo, hi] = P.nearestRangeKhz(this.band, mixes, khz);
    const where = mixes > 1 ? ` in a ${mixes === 2 ? 'two-mixes-per-carrier' : '4-channel'} wideband preset` : '';
    return `${khzToMhz(khz)} MHz cannot be tuned on band ${this.band}${where}; the nearest tunable range is ${khzToMhz(lo)}..${khzToMhz(hi)} MHz`;
  }

  /**
   * Frequency in MHz, quantised to the 25 kHz raster. A frequency the unit's band cannot tune in
   * its current preset is refused with a RangeError rather than sent: the unit ignores it and the
   * read-back would only show the old one. Bands have holes, and a wideband carrier has to stay
   * inside one TV channel and clear of the band edges.
   */
  async setFrequencyMhz(channel, mhz) {
    const session = this.requireSession();
    const khz = clampKhz(quantizeKhz(mhzToKhz(mhz)));
    const reason = this.untunableReason(mhz);
    if (reason) throw new RangeError(reason);
    const r = await session.set(chanAddr(channel, OBJ.FREQ_KHZ), encodeU32(khz));
    return {
      ...writeResult(r, r.after && r.after.length === 4 ? khzToMhz(r.after.readUInt32BE(0)) : null),
      requestedMhz: khzToMhz(khz),
    };
  }

  async setTxPowerMode(channel, mode) {
    const session = this.requireSession();
    const idx = typeof mode === 'number' ? mode : txPowerIndex(mode);
    if (idx === null || idx === undefined) throw new RangeError(`unknown TX power mode ${mode}`);
    const r = await session.set(chanAddr(channel, OBJ.TX_POWER), encodeU8(idx));
    return writeResult(r, r.after && r.after.length === 1 ? txPowerLabel(r.after[0]) : null);
  }

  async setAudioMode(channel, mode) {
    const session = this.requireSession();
    const idx = typeof mode === 'number' ? mode : audioModeIndex(mode);
    if (idx === null || idx === undefined) throw new RangeError(`unknown audio mode ${mode}`);
    const r = await session.set(chanAddr(channel, OBJ.AUDIO_MODE), encodeU8(idx));
    return writeResult(r, r.after && r.after.length === 1 ? audioModeLabel(r.after[0]) : null);
  }

  /**
   * The name is read from 0x08fb but written through 0x0001: the unit answers a
   * SET on 0x08fb with SET_FAIL NOT_WRITABLE, and a SET on 0x0001 shows up on
   * both addresses at once (ADTQ G57 NACLOCK, 2026-09-08).
   */
  async setChannelName(channel, name) {
    const session = this.requireSession();
    const clean = String(name).replace(/[^\x20-\x7e]/g, '').replace(P.CHANNEL_NAME_FORBIDDEN, '').slice(0, CHANNEL_NAME_MAX);
    if (!clean.trim()) throw new RangeError(`a channel name needs 1-${CHANNEL_NAME_MAX} printable characters`);
    const r = await session.set(chanAddr(channel, OBJ.CHAN_NAME_ALT), encodeString(clean));
    return writeResult(r, r.after ? decodeString(r.after) : null);
  }

  /** Input selection per channel: 'Rear Panel' or 'Dante'. */
  async setInputSource(channel, source) {
    const session = this.requireSession();
    const i = P.INPUT_SOURCES.indexOf(source);
    if (i < 0) throw new RangeError(`input must be one of ${P.INPUT_SOURCES.join(', ')}`);
    const r = await session.set(chanAddr(channel, OBJ.INPUT_SELECT), encodeU8(i));
    return writeResult(r, r.after && r.after.length === 1 ? P.INPUT_SOURCES[r.after[0]] ?? null : null);
  }

  /** Analog sensitivity per channel: 'Aux (+18 dBV FS)' or 'Line (+28 dBV FS)'. */
  async setAnalogSensitivity(channel, level) {
    const session = this.requireSession();
    const i = P.ANALOG_SENSITIVITIES.indexOf(level);
    if (i < 0) throw new RangeError(`sensitivity must be one of ${P.ANALOG_SENSITIVITIES.join(', ')}`);
    const r = await session.set(chanAddr(channel, OBJ.ANALOG_SENSITIVITY), encodeU8(i));
    return writeResult(r, r.after && r.after.length === 1 ? P.ANALOG_SENSITIVITIES[r.after[0]] ?? null : null);
  }

  /** Digital gain in whole dB; the unit refuses anything outside GAIN_MIN_DB..GAIN_MAX_DB. */
  async setGainDb(channel, db) {
    const session = this.requireSession();
    const n = Math.round(Number(db));
    if (!Number.isFinite(n) || n < P.GAIN_MIN_DB || n > P.GAIN_MAX_DB) throw new RangeError(`gain must be ${P.GAIN_MIN_DB}..${P.GAIN_MAX_DB} dB`);
    const r = await session.set(chanAddr(channel, OBJ.AUDIO_GAIN_DB), P.encodeI8(n));
    return writeResult(r, r.after && r.after.length === 1 ? r.after.readInt8(0) : null);
  }

  // -- the settings shared with the Axient Digital receivers (addresses read-confirmed on an ADTD) --

  /** Tone generator level: 'Off' or a dB figure from TONE_LEVELS_DB. */
  async setToneLevel(channel, level) {
    const session = this.requireSession();
    const db = typeof level === 'string' && /^off$/i.test(level) ? P.TONE_OFF_DB : Number(level);
    if (db !== P.TONE_OFF_DB && !P.TONE_LEVELS_DB.includes(db)) throw new RangeError(`tone level must be Off or one of ${P.TONE_LEVELS_DB.join(', ')} dB`);
    const r = await session.set(chanAddr(channel, OBJ.TONE_LEVEL_DB), P.encodeI8(db));
    return writeResult(r, r.after && r.after.length === 1 ? P.toneLevelLabel(r.after.readInt8(0)) : null);
  }

  async setToneFrequencyHz(channel, hz) {
    const session = this.requireSession();
    const n = Math.round(Number(hz));
    if (!Number.isFinite(n) || n < P.TONE_FREQ_MIN_HZ || n > P.TONE_FREQ_MAX_HZ) throw new RangeError(`tone frequency must be ${P.TONE_FREQ_MIN_HZ}..${P.TONE_FREQ_MAX_HZ} Hz`);
    const r = await session.set(chanAddr(channel, OBJ.TONE_FREQ_HZ), P.encodeU16(n));
    return writeResult(r, r.after && r.after.length === 2 ? r.after.readUInt16BE(0) : null);
  }

  /** The Device ID shown on the panel and in the vendor software. */
  async setDeviceName(name) {
    const session = this.requireSession();
    const clean = String(name).replace(/[^\x20-\x7e]/g, '').slice(0, P.DEVICE_NAME_MAX);
    const r = await session.set(P.DEV.NAME, encodeString(clean));
    return writeResult(r, r.after ? decodeString(r.after) : null);
  }

  #setDeviceFlag(addr, on) {
    const session = this.requireSession();
    return session.set(addr, encodeU8(on ? 1 : 0)).then((r) => writeResult(r, r.after && r.after.length === 1 ? r.after[0] === 1 : null));
  }

  /** The unit's identify flash (its front panel flashes until it is switched off). */
  setIdentify(on) {
    return this.#setDeviceFlag(P.DEV.IDENTIFY, on);
  }

  /** One channel's identify flash. */
  async setChannelIdentify(channel, on) {
    const session = this.requireSession();
    const r = await session.set(chanAddr(channel, OBJ.IDENTIFY), encodeU8(on ? 1 : 0));
    return writeResult(r, r.after && r.after.length === 1 ? r.after[0] === 1 : null);
  }

  // -- the network side: the control port, the two Dante ports, the Dante device settings ------

  /**
   * Every network property, flat by key: `{ controlMode: 'DHCP', controlAddress: '10.0.0.20', … }`,
   * null where the unit gave no value. The MAC addresses are read once. The unit holds IP
   * addresses as 4-byte numbers; which end comes first is told from the control port's own
   * address, which is the address this session talks to.
   */
  async readNetwork({ fresh = false } = {}) {
    const session = this.requireSession();
    const wanted = N.NETWORK_PROPS.filter((p) => fresh || !(p.fixed && this.fixedProps[p.key] != null));
    const { replies, unanswered } = await session.getMany(wanted.map((p) => p.addr));
    const own = replies.get(0x01010102);
    if (own?.vector === DMP.GET_REPLY && own.value.length === 4) {
      const forwards = [...own.value].join('.');
      const backwards = [...own.value].reverse().join('.');
      if (forwards !== this.host && backwards === this.host) this.ipLittleEndian = true;
      else if (forwards === this.host) this.ipLittleEndian = false;
    }
    const out = {};
    for (const prop of N.NETWORK_PROPS) {
      const reply = replies.get(prop.addr);
      let value = reply?.vector === DMP.GET_REPLY ? N.decodeNetwork(prop, reply.value, { littleEndian: this.ipLittleEndian }) : null;
      if (prop.fixed) {
        if (value !== null) this.fixedProps[prop.key] = value;
        else value = this.fixedProps[prop.key] ?? null;
      }
      out[prop.key] = value;
    }
    return { network: out, unanswered: unanswered.length, asked: wanted.length };
  }

  // -- alerts: fault flags, overloads, and the packs linked to each channel ---------------------

  /**
   * What the alerts are built from (alerts.js), read only for the kinds asked for:
   * `{ faults, extDc, deviceMuted, channels: { n: { overloadL, overloadR, limiter, freqCompat, links } } }`.
   * A field is null when the unit gave no value. `links` is `[{ slot, cid, name, online }]` for
   * the occupied link slots; which slots are occupied is rescanned when `scanLinks` is set and
   * remembered in between (a pack is linked or unlinked rarely, and that is 8 reads a channel).
   */
  async readAlertSources(want = {}, { scanLinks = false } = {}) {
    const session = this.requireSession();
    const addrs = [];
    const wantLinks = want.packBattery || want.packOffline;
    if (want.unitFault) for (const f of AL.FAULTS) addrs.push(f.addr);
    if (want.externalPower) addrs.push(AL.ADDR.EXT_DC_STATUS);
    if (want.rfMuted) addrs.push(AL.ADDR.DEVICE_RF_MUTE);
    const channels = channelList(this.channels);
    for (const ch of channels) {
      if (want.audioOverload) addrs.push(chanAddr(ch, AL.OBJ.OVERLOAD_L), chanAddr(ch, AL.OBJ.OVERLOAD_R));
      if (want.limiter) addrs.push(chanAddr(ch, AL.OBJ.LIMITER));
      if (want.frequencyNotCompatible) addrs.push(chanAddr(ch, AL.OBJ.FREQ_COMPAT));
    }
    if (wantLinks && (scanLinks || !this.linkSlots)) {
      const cidAddrs = channels.flatMap((ch) => Array.from({ length: AL.LINK_SLOTS }, (_, s) => chanAddr(ch, AL.OBJ.LINK_CID + s)));
      const { replies } = await session.getMany(cidAddrs);
      const slots = {};
      let answered = false;
      for (const ch of channels) {
        slots[ch] = [];
        for (let s = 0; s < AL.LINK_SLOTS; s += 1) {
          const reply = replies.get(chanAddr(ch, AL.OBJ.LINK_CID + s));
          if (reply) answered = true;
          const cid = reply?.vector === DMP.GET_REPLY ? AL.cidOf(reply.value) : null;
          if (cid) slots[ch].push({ slot: s, cid });
        }
      }
      // nothing answered at all: keep what was known rather than forget every pack
      if (answered || !this.linkSlots) this.linkSlots = slots;
    }
    if (wantLinks) for (const ch of channels) for (const { slot } of this.linkSlots?.[ch] ?? []) addrs.push(chanAddr(ch, AL.OBJ.LINK_STATUS + slot), chanAddr(ch, AL.OBJ.LINK_NAME + slot));
    const { replies, unanswered } = addrs.length ? await session.getMany(addrs) : { replies: new Map(), unanswered: [] };
    const value = (addr) => {
      const r = replies.get(addr);
      return r?.vector === DMP.GET_REPLY ? r.value : null;
    };
    const bool = (addr) => {
      const v = value(addr);
      return v && v.length === 1 ? v[0] === 1 : null;
    };
    const byte = (addr, signed = false) => {
      const v = value(addr);
      return v && v.length === 1 ? (signed ? v.readInt8(0) : v[0]) : null;
    };
    const out = { faults: {}, extDc: byte(AL.ADDR.EXT_DC_STATUS, true), deviceMuted: bool(AL.ADDR.DEVICE_RF_MUTE), channels: {} };
    for (const f of AL.FAULTS) out.faults[f.key] = bool(f.addr);
    for (const ch of channels) {
      const links = [];
      if (wantLinks) {
        for (const { slot, cid } of this.linkSlots?.[ch] ?? []) {
          const status = byte(chanAddr(ch, AL.OBJ.LINK_STATUS + slot));
          const name = decodeString(value(chanAddr(ch, AL.OBJ.LINK_NAME + slot)) ?? Buffer.alloc(0));
          links.push({ slot, cid, name: name || null, online: status === null ? null : status === 1 });
        }
      }
      out.channels[ch] = {
        overloadL: bool(chanAddr(ch, AL.OBJ.OVERLOAD_L)),
        overloadR: bool(chanAddr(ch, AL.OBJ.OVERLOAD_R)),
        limiter: bool(chanAddr(ch, AL.OBJ.LIMITER)),
        freqCompat: byte(chanAddr(ch, AL.OBJ.FREQ_COMPAT)),
        links,
      };
    }
    return { sources: out, unanswered: unanswered.length, asked: addrs.length };
  }

  /**
   * Writes one network property by its id (`ipMode`, `staticIpAddress`, `danteSampleRate`, …) and
   * reads it back. Changing the control port's mode or address can move the unit to another
   * address: the session then drops and the read-back never comes (`value: null`).
   */
  async setNetworkProperty(id, value) {
    const session = this.requireSession();
    const prop = N.NETWORK_PROP_BY_ID.get(id);
    if (!prop) throw new RangeError(`no network property ${id}`);
    const bad = N.networkValueError(prop, value);
    if (bad) throw new RangeError(`${id} expects ${bad}`);
    const order = { littleEndian: this.ipLittleEndian };
    const r = await session.set(prop.addr, N.encodeNetwork(prop, value, order));
    return { ...writeResult(r, r.after ? N.decodeNetwork(prop, r.after, order) : null), key: prop.key };
  }

  setPowerLock(on) {
    return this.#setDeviceFlag(P.DEV.POWER_LOCK, on);
  }

  setPanelLock(on) {
    return this.#setDeviceFlag(P.DEV.PANEL_LOCK, on);
  }

  /**
   * The operational preset, as the transmission-mode code the vendor software writes (one of the unit's
   * RF_MODE_LIST). The unit reboots to apply it, so the read-back usually never comes: a SET that
   * is not refused is reported as taken with `restarting: true`, and the session will drop while
   * the unit restarts.
   */
  async setOperationalPreset(code) {
    const session = this.requireSession();
    const listReply = await session.get(P.DEV.RF_MODE_LIST);
    const codes = listReply && listReply.vector === DMP.GET_REPLY ? P.decodeModeList(listReply.value) : null;
    const n = Number(code);
    if (!codes) throw new Error('the unit did not give its preset list');
    if (!codes.includes(n)) throw new RangeError(`preset must be one of ${codes.join(', ')}`);
    const r = await session.set(P.DEV.RF_MODE_CODE, encodeU8(n), 1500);
    if (r.refused) return writeResult(r, r.after && r.after.length === 1 ? r.after[0] : null);
    if (r.after && r.after.length === 1) {
      this.rfModeCode = r.after[0];
      return { ok: r.after[0] === n, value: r.after[0] };
    }
    this.rfModeCode = n;
    return { ok: true, value: n, restarting: true };
  }

  /**
   * EXPERIMENT, command line only: write the band string at its read address. On the unit a band
   * change (from the panel's hidden menu) reboots it, resets its network configuration to DHCP and
   * resets the preset; whether this address takes a SET is what the command finds out.
   */
  async setBandExperimental(band) {
    const session = this.requireSession();
    const clean = String(band).trim().toUpperCase();
    if (!/^[A-Z][0-9]{1,2}[A-Z]?$/.test(clean)) throw new RangeError('a band looks like K54 or G57');
    const r = await session.set(P.DEV.BAND, encodeString(clean), 1500);
    if (r.refused) return writeResult(r, r.after ? decodeString(r.after) : null);
    if (r.after) return { ok: decodeString(r.after) === clean, value: decodeString(r.after) };
    return { ok: true, value: clean, restarting: true };
  }

  /**
   * Encryption, device-wide: `03` on, `00` off, written at the status object on channel 1. The
   * unit applies it a moment after the SET (the read straight after still shows the old value;
   * 2.5 s later every channel reads the new one — ADTD, 2026-10-27), so the status is polled.
   * `copies` is what every channel reads afterwards: they always agree.
   */
  async setEncryption(on) {
    const session = this.requireSession();
    const want = on ? 3 : 0;
    const r = await session.set(chanAddr(1, OBJ.ENCRYPTION), encodeU8(want));
    let status = r.after && r.after.length === 1 ? r.after[0] : null;
    for (let i = 0; i < 16 && !r.refused && status !== want; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      const again = await session.get(chanAddr(1, OBJ.ENCRYPTION));
      if (again && again.vector === DMP.GET_REPLY && again.value.length === 1) status = again.value[0];
    }
    const result = writeResult({ ...r, ok: r.refused === null && status === want }, status === null ? null : encryptionLabel(status));
    const copies = {};
    for (const ch of channelList(this.channels)) {
      const reply = await session.get(chanAddr(ch, OBJ.ENCRYPTION));
      copies[ch] = reply && reply.vector === DMP.GET_REPLY ? encryptionLabel(reply.value[0]) : null;
    }
    return { ...result, copies };
  }

  /** Fan Mode: `true` for On (always), `false` for Auto. */
  setFanAlwaysOn(on) {
    return this.#setDeviceFlag(P.DEV.FAN_ALWAYS_ON, on);
  }
}

/** `{ ok, value }`, plus `refused` naming the SET_FAIL reason when the device sent one. */
function writeResult(r, value) {
  const out = { ok: r.ok, value };
  if (r.refused !== null && r.refused !== undefined) out.refused = DMP_FAIL_REASON[r.refused] ?? `code ${r.refused}`;
  return out;
}

export { CHANNEL_COUNT };
