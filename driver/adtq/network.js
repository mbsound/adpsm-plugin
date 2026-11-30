// The unit's network side and its identify flash, from the unit's device description: the
// control port's IP settings, the two Dante ports, and the Dante device settings. The same
// addresses on an ADTQ and an ADTD. None of them has been read or written on a unit yet; the
// fake models what the description says.
//
// One table drives everything: the driver reads and writes from it, the adapter builds its
// property descriptors and state from it, and the fake accepts what it allows.

import { isIpv4 } from '../netutil.js';
import { decodeString, encodeString } from './properties.js';

/** Device scope, replaced whole: `{ control, dantePrimary, danteSecondary, dante }`. */
export const NETWORK_KEY = 'x.shure-adtq.network';

export const IP_MODES = Object.freeze(['DHCP', 'Static']);
export const DANTE_SAMPLE_RATES = Object.freeze([48000, 96000]);
export const DANTE_ENCODINGS = Object.freeze({ 24: 'PCM 24', 32: 'PCM 32' });
export const DANTE_NETWORK_MODES = Object.freeze({ 1: 'Switched', 2: 'Redundant' });
export const DANTE_DOMAIN_STATES = Object.freeze({ 0: 'None', 1: 'Initializing', 2: 'Disconnected', 3: 'Connected' });
/** Dante's receive latency steps, in ms (the unit holds microseconds; 1000 by default). */
export const DANTE_LATENCIES_MS = Object.freeze([0.25, 0.5, 1, 2, 5]);
export const DANTE_NAME_MAX = 31;
const DANTE_NAME = /^[a-zA-Z0-9]$|^[a-zA-Z0-9][a-zA-Z0-9-]{0,29}[a-zA-Z0-9]$/;

const port = (group, base, ids) => [
  { key: `${group}Mac`, path: [group, 'mac'], addr: base + 0x00, kind: 'mac', fixed: true },
  { key: `${group}Mode`, path: [group, 'mode'], addr: base + 0x01, kind: 'enum', options: { 0: IP_MODES[0], 1: IP_MODES[1] }, size: 1, id: ids.mode },
  { key: `${group}Address`, path: [group, 'address'], addr: base + 0x02, kind: 'ip' },
  { key: `${group}Subnet`, path: [group, 'subnet'], addr: base + 0x03, kind: 'ip' },
  { key: `${group}Gateway`, path: [group, 'gateway'], addr: base + 0x04, kind: 'ip' },
  { key: `${group}StaticAddress`, path: [group, 'staticAddress'], addr: base + 0x05, kind: 'ip', id: ids.address },
  { key: `${group}StaticSubnet`, path: [group, 'staticSubnet'], addr: base + 0x06, kind: 'mask', id: ids.subnet },
  { key: `${group}StaticGateway`, path: [group, 'staticGateway'], addr: base + 0x07, kind: 'ip', id: ids.gateway },
];

/**
 * `key` is the flat name in the driver's device state, `path` where it sits under NETWORK_KEY,
 * `id` the property a controller writes it by (absent: read-only), `fixed` what cannot change.
 */
export const NETWORK_PROPS = Object.freeze([
  ...port('control', 0x01010100, { mode: 'ipMode', address: 'staticIpAddress', subnet: 'staticSubnetMask', gateway: 'staticGateway' }),
  ...port('dantePrimary', 0x01400400, { mode: 'dantePrimaryIpMode', address: 'dantePrimaryStaticIpAddress', subnet: 'dantePrimaryStaticSubnetMask', gateway: 'dantePrimaryStaticGateway' }),
  ...port('danteSecondary', 0x01400500, { mode: 'danteSecondaryIpMode', address: 'danteSecondaryStaticIpAddress', subnet: 'danteSecondaryStaticSubnetMask', gateway: 'danteSecondaryStaticGateway' }),
  { key: 'danteName', path: ['dante', 'name'], addr: 0x01400112, kind: 'danteName', id: 'danteDeviceName' },
  { key: 'danteNameConflict', path: ['dante', 'nameConflict'], addr: 0x01400120, kind: 'bool' },
  { key: 'danteNetworkMode', path: ['dante', 'networkMode'], addr: 0x01400303, kind: 'enum', options: DANTE_NETWORK_MODES, size: 1, id: 'danteNetworkMode' },
  { key: 'danteLatencyMs', path: ['dante', 'latencyMs'], addr: 0x01400304, kind: 'latency', id: 'danteLatency' },
  { key: 'danteClockMaster', path: ['dante', 'clockMaster'], addr: 0x01400310, kind: 'bool' },
  { key: 'danteTxFlows', path: ['dante', 'txFlows'], addr: 0x01400330, kind: 'u8' },
  { key: 'danteRxFlows', path: ['dante', 'rxFlows'], addr: 0x01400331, kind: 'u8' },
  { key: 'danteSampleRate', path: ['dante', 'sampleRate'], addr: 0x01400340, kind: 'rate', id: 'danteSampleRate' },
  { key: 'danteEncoding', path: ['dante', 'encoding'], addr: 0x01400341, kind: 'enum', options: DANTE_ENCODINGS, size: 2, id: 'danteEncoding' },
  { key: 'danteLocked', path: ['dante', 'locked'], addr: 0x01400361, kind: 'bool' },
  { key: 'danteDomain', path: ['dante', 'domain'], addr: 0x01400610, kind: 'enum', options: DANTE_DOMAIN_STATES, size: 1 },
]);

export const NETWORK_PROP_BY_ADDR = new Map(NETWORK_PROPS.map((p) => [p.addr, p]));
export const NETWORK_PROP_BY_ID = new Map(NETWORK_PROPS.filter((p) => p.id).map((p) => [p.id, p]));

const ipText = (v, littleEndian) => {
  const b = littleEndian ? [v[3], v[2], v[1], v[0]] : [...v];
  return b.join('.');
};
const ipBytes = (text, littleEndian) => {
  const b = text.split('.').map(Number);
  return Buffer.from(littleEndian ? b.reverse() : b);
};

/** True for a contiguous subnet mask ("255.252.0.0"), not "0.0.0.0". */
export function isSubnetMask(text) {
  if (!isIpv4(text)) return false;
  const n = text.split('.').reduce((acc, o) => acc * 256 + Number(o), 0);
  if (n === 0) return false;
  const inverted = (~n >>> 0);
  return (inverted & (inverted + 1)) === 0;
}

/**
 * A raw value as the plugin reports it, or null when the bytes are not that kind. Addresses are
 * 4-byte numbers; `littleEndian` is the byte order the unit turned out to use (see
 * `AdtqDevice.readNetwork`, which tells it from the control port's own address).
 */
export function decodeNetwork(prop, v, { littleEndian = false } = {}) {
  if (!v) return null;
  switch (prop.kind) {
    case 'ip':
    case 'mask':
      return v.length === 4 ? ipText(v, littleEndian) : null;
    case 'mac':
      return v.length === 6 ? [...v].map((b) => b.toString(16).padStart(2, '0')).join(':') : null;
    case 'bool':
      return v.length === 1 ? v[0] === 1 : null;
    case 'u8':
      return v.length === 1 ? v[0] : null;
    case 'enum': {
      if (v.length !== prop.size) return null;
      return prop.options[v.readUIntBE(0, v.length)] ?? null;
    }
    case 'rate':
      return v.length === 4 ? v.readUInt32BE(0) : null;
    case 'latency':
      return v.length === 4 ? v.readUInt32BE(0) / 1000 : null;
    case 'danteName':
      return decodeString(v);
    default:
      return null;
  }
}

/** Why `value` cannot be written to `prop`, or null when it can. */
export function networkValueError(prop, value) {
  switch (prop.kind) {
    case 'ip':
      return typeof value === 'string' && isIpv4(value) ? null : 'an IPv4 address such as 10.0.0.20';
    case 'mask':
      return typeof value === 'string' && isSubnetMask(value) ? null : 'a subnet mask such as 255.252.0.0';
    case 'enum':
      return Object.values(prop.options).includes(value) ? null : `one of ${Object.values(prop.options).join(', ')}`;
    case 'rate':
      return DANTE_SAMPLE_RATES.includes(Number(value)) ? null : `one of ${DANTE_SAMPLE_RATES.join(', ')} Hz`;
    case 'latency':
      return DANTE_LATENCIES_MS.includes(Number(value)) ? null : `one of ${DANTE_LATENCIES_MS.join(', ')} ms`;
    case 'danteName':
      return typeof value === 'string' && DANTE_NAME.test(value) ? null : `1-${DANTE_NAME_MAX} letters, digits and hyphens, not starting or ending with a hyphen`;
    default:
      return 'nothing: it is read-only';
  }
}

/** The bytes to SET for a value `networkValueError` passed. */
export function encodeNetwork(prop, value, { littleEndian = false } = {}) {
  switch (prop.kind) {
    case 'ip':
    case 'mask':
      return ipBytes(value, littleEndian);
    case 'enum': {
      const code = Number(Object.keys(prop.options).find((k) => prop.options[k] === value));
      const b = Buffer.alloc(prop.size);
      b.writeUIntBE(code, 0, prop.size);
      return b;
    }
    case 'rate': {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(Number(value), 0);
      return b;
    }
    case 'latency': {
      const b = Buffer.alloc(4);
      b.writeUInt32BE(Math.round(Number(value) * 1000), 0);
      return b;
    }
    case 'danteName':
      return encodeString(value);
    default:
      throw new RangeError(`${prop.key} is read-only`);
  }
}

/** The nested object reported under NETWORK_KEY, from the flat device state; null when empty. */
export function networkState(device) {
  const out = {};
  let any = false;
  for (const prop of NETWORK_PROPS) {
    const v = device[prop.key];
    if (v === null || v === undefined) continue;
    (out[prop.path[0]] ??= {})[prop.path[1]] = v;
    any = true;
  }
  return any ? out : null;
}

/** What a property's control offers, as a PropertyControl value descriptor. */
export function networkValueDescriptor(prop) {
  switch (prop.kind) {
    case 'enum':
      return { type: 'enum', options: Object.values(prop.options) };
    case 'rate':
      return { type: 'enum', options: [...DANTE_SAMPLE_RATES], unit: 'Hz' };
    case 'latency':
      return { type: 'enum', options: [...DANTE_LATENCIES_MS], unit: 'ms' };
    case 'danteName':
      return { type: 'string', maxLength: DANTE_NAME_MAX };
    default:
      return { type: 'string', maxLength: 15 };
  }
}
