// Alerts: conditions on the unit and on the packs linked to it that a person should hear
// about. Each kind can be switched off in the plugin's settings. The addresses and meanings
// are the unit's device description; a pack's battery is read from the pack itself (packs.js).
//
// What is confirmed on a unit: the link slots (a capture of the vendor software with an ADTQ
// read pack IDs at 0x0f10+slot and names at 0x1000+slot, "Mr Stevens", "ADXR-A"). The fault
// flags, overload flags and the pack battery route have not been read on hardware yet.

/** The kinds of alert, in the order the settings list them. `configId` is the plugin setting that switches one off. */
export const ALERT_KINDS = Object.freeze([
  { id: 'packBattery', configId: 'alertPackBattery', default: true, label: 'Pack battery low', help: 'A pack linked to a transmit channel is at or below the bars set below. The battery is read from the pack over ShowLink, through the transmitter.' },
  { id: 'packOffline', configId: 'alertPackOffline', default: true, label: 'Linked pack offline', help: 'A pack linked to a transmit channel is not reachable over ShowLink (off, out of range, or on another ShowLink network).' },
  { id: 'unitFault', configId: 'alertUnitFault', default: true, label: 'Transmitter faults', help: "The transmitter's own fault flags: self-test, power, DC module, RF calibration, FPGA and Dante processor." },
  { id: 'externalPower', configId: 'alertExternalPower', default: true, label: 'External DC power lost', help: 'A DC module is fitted but is not supplying power.' },
  { id: 'audioOverload', configId: 'alertAudioOverload', default: true, label: 'Audio input overload', help: "A channel's audio input is overloading." },
  { id: 'danteNameConflict', configId: 'alertDanteNameConflict', default: true, label: 'Dante name conflict', help: "Another Dante device on the network has this unit's Dante name." },
  { id: 'frequencyNotCompatible', configId: 'alertFrequencyNotCompatible', default: true, label: 'Frequency not on the compatible list', help: "A channel's frequency is not on the frequency server's compatible list. Silent when there is no frequency server." },
  { id: 'limiter', configId: 'alertLimiter', default: false, label: 'Audio limiter active', help: "A channel's input limiter is working." },
  { id: 'rfMuted', configId: 'alertRfMuted', default: false, label: 'RF muted', help: 'A channel, or the whole unit, has its RF output muted.' },
]);

/**
 * The pack battery threshold, in bars: an alert at this many bars or fewer. The vendor
 * software's own rule and limits (its low-battery-bars alert: 0 to 4, 1 unless changed).
 */
export const BATTERY_BARS = Object.freeze({ configId: 'alertPackBatteryBars', default: 1, min: 0, max: 4 });

/** `{ packBattery: true, …, packBatteryBars: 1 }` from the plugin's settings; a setting that is absent takes its default. */
export function alertSettings(pluginConfig = {}) {
  const out = {};
  for (const kind of ALERT_KINDS) out[kind.id] = typeof pluginConfig[kind.configId] === 'boolean' ? pluginConfig[kind.configId] : kind.default;
  const bars = Number(pluginConfig[BATTERY_BARS.configId]);
  out.packBatteryBars = Number.isInteger(bars) && bars >= BATTERY_BARS.min && bars <= BATTERY_BARS.max ? bars : BATTERY_BARS.default;
  return out;
}

/** The unit's fault flags (booleans, device-wide). */
export const FAULTS = Object.freeze([
  { addr: 0x0130101b, key: 'selfTest', severity: 'critical', text: 'failed its firmware self-test' },
  { addr: 0x01301014, key: 'power', severity: 'critical', text: 'reports a power fault' },
  { addr: 0x01301015, key: 'dcModule', severity: 'warning', text: 'reports a DC module fault' },
  { addr: 0x01301013, key: 'rfCalibration', severity: 'warning', text: 'reports an RF calibration fault' },
  { addr: 0x01301008, key: 'fpgaAuth', severity: 'critical', text: 'reports an FPGA authentication fault' },
  { addr: 0x01301002, key: 'fpga', severity: 'warning', text: 'reports a problem with its FPGA processor' },
  { addr: 0x01301001, key: 'dante', severity: 'warning', text: 'reports a problem with its Dante processor' },
  { addr: 0x0130101c, key: 'smOffline', severity: 'warning', text: 'reports its system module offline' },
]);

export const ADDR = Object.freeze({
  EXT_DC_STATUS: 0x010f0100, // signed byte: -1 unknown, 0 none fitted, 1 fitted with no power, 2 power available, 3 running on it
  DEVICE_RF_MUTE: 0x0107000d, // bool: every channel muted
});
/** Per-channel objects. */
export const OBJ = Object.freeze({
  LIMITER: 0x01da, // bool
  OVERLOAD_L: 0x01dc, // bool
  OVERLOAD_R: 0x01dd, // bool
  FREQ_COMPAT: 0x0805, // 0 not on the compatible list, 1 on it, 2 no frequency server or an empty list
  LINK_COUNT: 0x0f00, // packs linked to the channel
  LINK_CID: 0x0f10, // + slot (0-7): the pack's 16-byte ID, zeros for an empty slot
  LINK_STATUS: 0x0f30, // + slot: 0 offline, 1 online
  LINK_NAME: 0x1000, // + slot: the pack's name
});
export const LINK_SLOTS = 8;

/** A pack's own battery properties (read from the pack, not from the transmitter). */
export const PACK = Object.freeze({
  BATTERY_TYPE: 0x010f0002, // 1 alkaline, 2 lithium, 3 NiMH, 4 Li-ion, 255 unknown
  BATTERY_BARS: 0x010f0003, // 0-5, 255 unknown
  BATTERY_MINUTES: 0x010f0004, // 0-6000, 65533-65535 not known; marked private in the pack's description and not read
  BATTERY_CHARGE: 0x010f000d, // 0-100 %, 254/255 not known
});
export const PACK_BATTERY_TYPES = Object.freeze({ 1: 'Alkaline', 2: 'Lithium', 3: 'NiMH', 4: 'Li-ion' });
const cidHex = (v) => (v && v.length === 16 && v.some((b) => b !== 0) ? v.toString('hex') : null);
export const cidOf = cidHex;

/**
 * `{ severity, text }` for a pack's battery when it is low, else null. The vendor software's
 * condition: the pack reports its bars (not 255, "unknown") and they are at or below the
 * threshold. Minutes are not part of it for a pack. An empty battery is marked critical.
 */
export function batteryAlert(battery, thresholdBars = BATTERY_BARS.default) {
  if (!battery || typeof battery.bars !== 'number' || battery.bars > thresholdBars) return null;
  const parts = [battery.bars === 1 ? '1 bar of 5' : `${battery.bars} of 5 bars`];
  if (typeof battery.percent === 'number') parts.push(`${battery.percent}%`);
  return { severity: battery.bars === 0 ? 'critical' : 'warning', text: parts.join(', ') };
}

/**
 * The warnings to raise, as the host's `{ id, severity, message }` list.
 *
 *   sources    what `AdtqDevice.readAlertSources` returned (null fields: not read or no answer)
 *   state      the adapter's cache: `{ device, channels }`, for names, mute and the Dante flag
 *   batteries  Map of pack ID (hex) -> `{ bars, percent, minutes }` from the pack monitor
 *   settings   `alertSettings(...)`
 *   unit       the name to call the transmitter by
 *
 * Ids are stable per condition and place (`pack-battery-<pack id>`, `audio-overload-ch2`), so
 * the host can tell a condition that persists from one that recurs.
 */
export function buildAlerts({ sources, state, batteries = new Map(), settings, unit = 'The transmitter' }) {
  const out = [];
  if (!sources) return out;
  const chName = (n) => {
    const name = state?.channels?.[n]?.name;
    return name ? `channel ${n} ("${name}")` : `channel ${n}`;
  };
  if (settings.unitFault) {
    for (const f of FAULTS) if (sources.faults?.[f.key] === true) out.push({ id: `fault-${f.key}`, severity: f.severity, message: `${unit} ${f.text}. Check the unit's front panel; if it persists after a restart, the unit needs service.` });
  }
  if (settings.externalPower && sources.extDc === 1) {
    out.push({ id: 'external-power', severity: 'warning', message: `${unit} has a DC module fitted but it is not supplying power. Check the DC supply and its cable.` });
  }
  if (settings.danteNameConflict && state?.device?.danteNameConflict === true) {
    out.push({ id: 'dante-name-conflict', severity: 'warning', message: `${unit}'s Dante name is also used by another device on the network. Rename one of them.` });
  }
  if (settings.rfMuted && sources.deviceMuted === true) {
    out.push({ id: 'rf-muted-unit', severity: 'info', message: `${unit} has every RF output muted.` });
  }
  for (const [n, ch] of Object.entries(sources.channels ?? {})) {
    if (settings.audioOverload && (ch.overloadL === true || ch.overloadR === true)) {
      const side = ch.overloadL && ch.overloadR ? 'left and right' : ch.overloadL ? 'left' : 'right';
      out.push({ id: `audio-overload-ch${n}`, severity: 'warning', message: `Audio input overload on ${chName(n)}, ${side}. Lower the level feeding it or its input sensitivity.` });
    }
    if (settings.limiter && ch.limiter === true) out.push({ id: `limiter-ch${n}`, severity: 'info', message: `The input limiter is working on ${chName(n)}.` });
    if (settings.frequencyNotCompatible && ch.freqCompat === 0) out.push({ id: `frequency-not-compatible-ch${n}`, severity: 'warning', message: `The frequency of ${chName(n)} is not on the frequency server's compatible list.` });
    if (settings.rfMuted && sources.deviceMuted !== true && state?.channels?.[n]?.muted === true && (state.channels[n].carrier ?? Number(n)) === Number(n)) {
      out.push({ id: `rf-muted-ch${n}`, severity: 'info', message: `RF is muted on ${chName(n)}.` });
    }
    for (const link of ch.links ?? []) {
      const pack = link.name ? `Pack "${link.name}"` : 'A pack';
      if (link.online === false) {
        if (settings.packOffline) out.push({ id: `pack-offline-${link.cid}`, severity: 'warning', message: `${pack} linked to ${chName(n)} is offline. Check that it is switched on, in range and on the same ShowLink network.` });
        continue;
      }
      if (!settings.packBattery) continue;
      const alert = batteryAlert(batteries.get(link.cid), settings.packBatteryBars);
      if (alert) out.push({ id: `pack-battery-${link.cid}`, severity: alert.severity, message: `${pack} on ${chName(n)} is low on battery: ${alert.text}. Change or charge its battery.` });
    }
  }
  return out;
}
