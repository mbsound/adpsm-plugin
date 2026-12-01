# ADTQ and ADTD properties

The DMP addresses this plugin reads and writes, and how their values decode.
The same map serves the ADTQ (four channels) and the ADTD (two).

## Addressing

```
0x02 <channel> <object>     a channel's property; channel index 0 = channel 1
0x01 <class> <property>     a property of the unit as a whole
```

A channel address is `0x02000000 | (channel - 1) << 16 | object`, so channel 1's
frequency is `0x02000804` and channel 3's is `0x02020804`.

Integers are big-endian. Strings are a 2-byte big-endian total length (the
header included) followed by ASCII. An address that does not exist answers a
read with GET_FAIL, reason `02`.

## Channel properties

| Object | Type | Meaning | Write |
|---|---|---|---|
| `0x0001` | string | the channel's name, 1–8 characters, none of `{` `}` `\|` | yes (`channelName`) |
| `0x0025` | bool | the channel's identify flash | yes (`identifyChannel`) |
| `0x0102` | i8 | gain, dB, −20 to +16 | yes (`gain`) |
| `0x0117`, `0x0119` | i32 | audio level, RMS, left and right, dB | no |
| `0x0118`, `0x011a` | i32 | audio level, peak, left and right, dB: the card's meters | no |
| `0x0127` | u16 | tone generator frequency, Hz, 400 to 1000 | yes (`toneFrequency`) |
| `0x0128` | i8 | tone generator level, dB: −60 to 0 in 6 dB steps, −128 = off | yes (`toneLevel`) |
| `0x0179` | u8 | input source in use: 0 none, 1 analog, 2 AES3, 3 Dante | no |
| `0x017a` | u8 | input selection: 0 Rear Panel, 1 Dante | yes (`inputSource`) |
| `0x01d3`, `0x01d4` | i32 | audio level, raw, left and right, dB | no |
| `0x01d5`, `0x01d6` | u8 | the panel's 7-dot meter, left and right: bit n lit = dot n+1 lit | no |
| `0x01da` | bool | input limiter active | no |
| `0x01dc`, `0x01dd` | bool | input overload, left and right | no |
| `0x0612` | u8 | analog sensitivity: 0 Aux (+18 dBV FS), 1 Line (+28 dBV FS) | yes (`analogSensitivity`) |
| `0x0613` | u8 | audio mode: 1 stereo, 0 mono (summed) | yes (`audioMode`) |
| `0x0802` | string | `"group,channel"` | no |
| `0x0804` | u32 | frequency, kHz, 25 kHz raster | yes (`frequency`) |
| `0x0805` | u8 | 0 frequency not on the compatible list, 1 on it, 2 no frequency server | no |
| `0x080e` | bool | RF mute | yes (`mute`) |
| `0x0811` | u8 | RF power: 0 Normal, 1 High, 2 Low (identifiers, not a scale) | yes (`txPowerMode`) |
| `0x081f` | u8 | mute status | no |
| `0x08fb` | string | the channel label; in a wideband preset, the names of a carrier's mixes joined by commas | no |
| `0x0f00` | u8 | number of packs linked to the channel | no |
| `0x0f10`+slot | 16 bytes | the ID of the pack in link slot 0–7; zeros when empty | no |
| `0x0f30`+slot | u8 | that pack's status: 0 offline, 1 online | no |
| `0x1000`+slot | string | that pack's name | no |
| `0x2000` | u8 | encryption: 0 off, 3 on; device-wide, written on channel 1, applied about 2 s later | yes (`rfEncryption`) |

A SET on `0x08fb` is refused (NOT_WRITABLE); a name is written at `0x0001`.

## Unit properties

| Address | Type | Meaning | Write |
|---|---|---|---|
| `0x01000000` | string | model | no |
| `0x01000002` | string | serial number | no |
| `0x01000012` | string | Device ID, up to 31 characters | yes (`deviceName`) |
| `0x01000021` | bool | the unit's identify flash | yes (`identify`) |
| `0x01000023` | bool | power lock | yes (`powerLock`) |
| `0x01000025` | u8 | fan mode: 0 automatic, 1 always on | yes (`fanMode`) |
| `0x0100002b` | string | uptime | no |
| `0x01070003` | string | band; a SET is refused | no |
| `0x0107000b` | u8 | the operational preset, as a transmission-mode code; the unit restarts to apply a change | yes (`operationalPreset`) |
| `0x0107000c` | list | the mode codes the band offers, in menu order: u16 total length, u32 count, a type byte, then u32 codes | no |
| `0x0107000d` | bool | every RF output muted | no |
| `0x01070052` | u8 | a derived preset identifier; a SET is refused | no |
| `0x01070088` | table | RF power levels by mode code, e.g. "Low (10 mW), Normal (20 mW), High (100 mW)" | no |
| `0x010c0010` | bool | front-panel lock | yes (`panelLock`) |
| `0x010f0100` | i8 | external DC: −1 unknown, 0 none fitted, 1 fitted with no power, 2 power available, 3 running on it | no |
| `0x01301001`, `02`, `08`, `13`, `14`, `15`, `1b`, `1c` | bool | fault flags: Dante processor, FPGA processor, FPGA authentication, RF calibration, power, DC module, firmware self-test, system module offline | no |

## Operational presets

A preset is a transmission-mode code. Which codes a unit offers depends on its
model and band.

| Code | Preset |
|---|---|
| 14, 13 | Narrowband; combined (ADTQ) |
| 26, 16 | Narrowband, spatial diversity; combined (ADTQ) |
| 18, 20 | 4-channel wideband; spatial diversity (ADTQ) |
| 42, 43 | 4-channel wideband, 2 frequencies; combined (ADTQ) |
| 40, 41 | 4-channel wideband, spatial diversity, 2 frequencies; combined (ADTQ) |
| 28 | 4-channel wideband, 4 frequencies (ADTQ) |
| 11, 12 | Analog FM; combined (ADTQ) |
| 23, 22 | Axient Digital Standard (PTP); combined (ADTQ) |
| 45, 46 | SC narrowband; combined (ADTD) |
| 3, 2, 5 | Narrowband; combined; spatial diversity (ADTD) |
| 31, 32 | 2-channel wideband; spatial diversity (ADTD) |
| 33, 34 | 2-channel wideband, 2 frequencies; combined (ADTD) |
| 6, 8 | 4-channel wideband; spatial diversity (ADTD) |
| 27, 30 | 4-channel wideband, 2 frequencies; combined (ADTD) |
| 0, 1 | Analog FM; combined (ADTD) |
| 10, 9 | Axient Digital Standard (PTP); combined (ADTD) |

## Wideband presets

In a wideband preset several mixes share one RF carrier: 4 in a "4-channel
wideband" preset and 2 in a "2-channel wideband" one. "2 frequencies" or "4
frequencies" adds carriers, each with the full set of mixes, so "4-channel
wideband, 2 frequencies" carries 8 mixes.

Every mix keeps its own name, gain, audio mode, tone and meters on its own
channel. The RF objects (`0x0802`, `0x0804`, `0x080e`, `0x0811`, `0x081f`,
`0x08fb`) answer only on a carrier's channel and are refused on the others.
Carrier n is on channel n. The plugin gives a mix its carrier's RF values, and
a write of frequency, power or mute from a mix goes to the carrier. It shows
the first carrier's mixes (4 on an ADTQ, 2 on an ADTD) and raises a notice
when the preset carries more.

## Tunable frequencies

`driver/adtq/band-ranges.js` holds the tunable ranges of every band, in kHz on
a 25 kHz raster. A band can have gaps. In a wideband preset a carrier stays
inside one 6 MHz TV channel, 0.4 MHz (4-channel) or 0.2 MHz (2-channel) clear
of its edges. A frequency outside the ranges for the unit's band and preset is
refused before anything is sent.

## Meters

The plugin subscribes to `0x0118`, `0x011a`, `0x01d5` and `0x01d6` on every
channel. The unit then pushes them on its own clock. A unit that pushes none is
read instead, no faster than every 500 ms.

## Network

The same addresses on both models. An IP address or mask is a 4-byte number;
the plugin tells the byte order from the control port's own current address.

| Address | Type | Meaning | Write |
|---|---|---|---|
| `0x01010100` | 6 bytes | control port MAC | no |
| `0x01010101` | u8 | control port IP mode: 0 DHCP, 1 Static | yes (`ipMode`) |
| `0x01010102`–`04` | u32 each | current address, subnet mask, gateway | no |
| `0x01010105`–`07` | u32 each | static address, subnet mask, gateway | yes (`staticIpAddress`, `staticSubnetMask`, `staticGateway`) |
| `0x01400400`–`07` | as above | Dante primary port: MAC, mode, current and static settings | mode and static settings |
| `0x01400500`–`07` | as above | Dante secondary port | mode and static settings |
| `0x01400112` | string, 31 | Dante device name: letters, digits, hyphens | yes (`danteDeviceName`) |
| `0x01400120` | bool | Dante name conflict | no |
| `0x01400303` | u8 | Dante network mode: 1 Switched, 2 Redundant | yes (`danteNetworkMode`) |
| `0x01400304` | u32 | Dante receive latency, microseconds | yes (`danteLatency`, in ms) |
| `0x01400310` | bool | Dante clock leader | no |
| `0x01400330`, `0x01400331` | u8 | Dante transmit and receive flows | no |
| `0x01400340` | u32 | Dante sample rate: 48000 or 96000 | yes (`danteSampleRate`) |
| `0x01400341` | u16 | Dante encoding: 24 or 32 (PCM) | yes (`danteEncoding`) |
| `0x01400361` | bool | Dante device lock | no |
| `0x01400610` | u8 | Dante domain: 0 none, 1 initializing, 2 disconnected, 3 connected | no |

Changing the control port's mode or static address can move the unit to
another address. The session then drops and the unit is found again by
discovery.

## Alerts

Raised as the host's warnings, rebuilt on every settings refresh and sent only
when the set changes. Each kind has a checkbox in the plugin's settings; a kind
that is off is not read from the unit.

| Kind (setting) | Default | Raised when | Id |
|---|---|---|---|
| Pack battery low (`alertPackBattery`, threshold `alertPackBatteryBars`) | on, at 1 bar | a linked, online pack reports its battery bars at or below the threshold (0 to 4); critical at 0 | `pack-battery-<pack id>` |
| Linked pack offline (`alertPackOffline`) | on | a linked pack reads offline | `pack-offline-<pack id>` |
| Transmitter faults (`alertUnitFault`) | on | a fault flag is set | `fault-<name>` |
| External DC power lost (`alertExternalPower`) | on | a DC module is fitted and has no power | `external-power` |
| Audio input overload (`alertAudioOverload`) | on | either side of a channel's input overloads | `audio-overload-ch<n>` |
| Dante name conflict (`alertDanteNameConflict`) | on | the flag is set | `dante-name-conflict` |
| Frequency not on the compatible list (`alertFrequencyNotCompatible`) | on | a channel reads 0 at `0x0805` | `frequency-not-compatible-ch<n>` |
| Audio limiter active (`alertLimiter`) | off | a channel's limiter is working | `limiter-ch<n>` |
| RF muted (`alertRfMuted`) | off | the unit or a carrier is muted | `rf-muted-unit`, `rf-muted-ch<n>` |

A pack's battery is a property of the pack, which is a device of its own. The
plugin finds each linked, online pack by its ID in SLP, holds one session with
it and reads its battery bars (`0x010f0003`, 0–5, 255 unknown) and charge
(`0x010f000d`, percent) once a minute. A pack that cannot be found or joined
has no reading and is retried a minute later.
