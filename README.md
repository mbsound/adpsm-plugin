# Shure ADPSM (ADTQ and ADTD) — SoundBase plugin

Puts Shure **ADTQ** (four-channel) and **ADTD** (two-channel) Axient Digital
PSM transmitters into SoundBase's device monitoring, over the network: every
channel's name, frequency, group/channel, RF power, gain, audio mode, RF mute
state and audio meters on a card, with the settings writable from it, plus the
unit's own settings, its network settings and alerts.

---

## Try it

```sh
npm install
npm run doctor      # is everything wired up?
npm test            # protocol vectors, the driver against a fake unit,
                    # the adapter through the real shell
npm run smoke       # boots main.js as SoundBase does and drives the fake
```

Nothing above needs hardware. The fake unit (`driver/fake/fake-adtq.js`)
speaks the same wire protocol on loopback.

### With a unit

The command-line tool talks to a unit through the plugin's own driver, with
SoundBase nowhere in the picture:

```sh
npm run adtq -- discover                     # who answers on the network?
npm run adtq -- status 192.0.2.10            # every mapped property, all channels
npm run adtq -- watch  192.0.2.10            # print what the unit pushes when something changes
npm run adtq -- mute   192.0.2.10 1 on       # RF mute channel 1
npm run adtq -- power  192.0.2.10 2 low
npm run adtq -- mode   192.0.2.10 2 mono
npm run adtq -- freq   192.0.2.10 3 500.125  # asks first: retuning drops the RF link
npm run adtq -- name   192.0.2.10 4 "Lead Vox"
npm run adtq -- meters 192.0.2.10            # count the meter readings the unit pushes
npm run adtq -- packs  192.0.2.10            # linked packs per channel and their batteries
npm run adtq -- network 192.0.2.10           # the network settings
npm run adtq -- identify 192.0.2.10 on       # flash the unit
```

Every write is followed by a read of the same property and reported as
`CONFIRMED` or `NOT APPLIED`, because a SET the device silently ignores is
otherwise indistinguishable from one that worked.

`SB_ADTQ_HOST=192.0.2.10 npm run smoke` adds a unit alongside the simulated
one and reads it. It changes nothing on it.

### Installing

Install the packaged release: `shure-adtq-<version>.zip` from the repository's
**Releases** page. GitHub's "Code → Download ZIP" is the source tree without
its dependencies; a plugin installed from it cannot start, and SoundBase reports
that it gave up after five restart attempts.

### In SoundBase

Put the folder where SoundBase looks for plugins, or point `SB_PLUGIN_DIRS` at
its parent — [docs/running-in-soundbase.md](docs/running-in-soundbase.md).
Units on the machine's network segment are discovered by SLP multicast and
appear in the device setup drawer; units elsewhere can be added by IP address
or listed under **Additional ADTQ addresses** in the plugin's settings. Tick
**Simulate an ADTQ** to get a simulated unit with no hardware at all.

## What is exposed

| On the card | State key | Writable |
|---|---|---|
| Channel name | `channelName` | yes (`channelName`), 1–8 characters |
| Frequency, MHz | `frequency` | yes (`frequency`), 25 kHz raster, within the unit's band |
| Group, channel | `groupChannel` `{ group, channel }` | no |
| RF mute | `mute`, and `rfState` = not muted | yes (`mute`) |
| RF power | `x.shure-adtq.txPowerMode` — `Normal` / `High` / `Low` | yes (`txPowerMode`) |
| Gain, dB | `gain` | yes (`gain`), −20…+16 in 1 dB steps |
| Audio mode | `audioModes.txMode` — `stereo` / `mono` | yes (`audioMode`) |
| Audio meters | `meters` (`af`, `afR`), and the panel's 7-dot meter as `x.shure-adtq.afDots` | no |
| Input selection | `x.shure-adtq.input.source` — Rear Panel / Dante, per channel | yes (`inputSource`) |
| Analog sensitivity | `x.shure-adtq.input.sensitivity` — Aux (+18 dBV FS) / Line (+28 dBV FS) | yes (`analogSensitivity`) |
| Tone generator | `x.shure-adtq.tone` `{ level, frequency }` per channel | yes (`toneLevel`, `toneFrequency`) |
| Encryption | `rfEncryption` `{ mode, enabled }`, device-wide | yes (`rfEncryption`) — every receiver re-syncs |
| Device ID | `deviceName` | yes (`deviceName`) |
| Unit settings | `x.shure-adtq.unit` — model, serial, band, uptime, fan mode, panel lock, power lock | fan (`fanMode`), locks (`panelLock`, `powerLock`) |
| Operational preset | `x.shure-adtq.unit.operationalPreset` | yes (`operationalPreset`) — **the unit restarts to apply it** and every channel is off air for the restart |
| Band | `x.shure-adtq.unit.band` | no |
| RF power table | `x.shure-adtq.unit.rfPower` — "Low (10 mW), Normal (20 mW), High (100 mW)" | no |
| Identify | `x.shure-adtq.unit.identify` (the unit), `x.shure-adtq.identify` (per channel) | yes (`identify`, `identifyChannel`) |
| Control network | `x.shure-adtq.network.control` — mode, address, subnet, gateway, MAC and the static settings | yes (`ipMode`, `staticIpAddress`, `staticSubnetMask`, `staticGateway`) — a change can move the unit to another address and drop the session |
| Dante ports | `x.shure-adtq.network.dantePrimary` / `.danteSecondary`, the same fields | yes (`dantePrimaryIpMode`, `dantePrimaryStaticIpAddress`, … and the `danteSecondary…` set) |
| Dante settings | `x.shure-adtq.network.dante` — name, network mode, sample rate, encoding, receive latency, clock leader, flows, lock, domain | yes (`danteDeviceName`, `danteNetworkMode`, `danteSampleRate`, `danteEncoding`, `danteLatency`) |
| Alerts | the host's warnings | each kind has an on/off setting in the plugin's settings |

The addresses behind each row are in
[docs/adtq-properties.md](docs/adtq-properties.md).

RF power is an extension key rather than SoundBase's `txPower` (milliwatts):
the unit exposes an enum whose indices are identifiers, not a scale.

**Two writes to think about before clicking.** Encryption is device-wide and
forces every receiver to re-sync. Gain is the level in someone's ears, so its
step is 1 dB and its limits are the unit's own.

**Wideband presets.** In a wideband preset several channels (mixes) share one
carrier: the unit answers frequency, group, RF power and mute only on the
carrier channel. Each channel's card shows its own name, gain, audio mode, tone
and meters, plus the carrier's frequency, power and mute, and a "Carrier" cell
with the names of the carrier's mixes; changing frequency, power or mute on any
mix changes the carrier. A preset with 2 or 4 frequencies carries a full set of
mixes on each carrier; the card shows the first carrier's mixes and a notice
says when there are more.

**Tunable frequencies.** The plugin carries every band's tunable ranges
(`driver/adtq/band-ranges.js`): bands have gaps, and in a wideband preset a
carrier must stay inside one 6 MHz TV channel and clear of its edges. A
frequency the unit's band cannot tune in its current preset is refused with the
nearest range that works, before anything is sent.

**The ADTD.** A second product, `plugin:shure-adtq/adtd`, with two channels;
discovery offers each unit as its own model.

**Meters.** The plugin subscribes to the audio meters and the unit pushes them
on its own clock, so meters cost no requests. A unit that pushes none is read
instead, no faster than every 500 ms.

**Alerts.** Pack battery low (at a settable number of bars), linked pack
offline, transmitter faults, external DC power lost, audio input overload,
Dante name conflict, frequency not on the compatible list, audio limiter
active and RF muted. Each can be switched off in the plugin's settings.

**The card.** SoundBase places the layout's nodes itself, by type and in the
order the manifest lists them. `meterStyle`, `region` and `labelFrom` are
ChannelMonitoring 1.1 layout properties, which is the version the manifest
declares and needs SDK 0.12.2 or later.

## Requirements

- Node 20 or newer; no native modules.
- The machine on the same network as the unit, with UDP 8427 (SLP) open in
  both directions. The devices answer SLP **to port 8427**, not to the
  request's source port, so the plugin binds it.
- Other control software can stay open: a unit serves more than one controller,
  and a change made in one shows in the other.

## Scripts

| | |
|---|---|
| `npm start` | run the plugin |
| `npm test` | the suite |
| `npm run doctor` | is this plugin well-formed? with fixes for anything that isn't |
| `npm run smoke` | boot as a child process, handshake, drive the simulated unit — what the host does |
| `npm run adtq -- …` | discover, read and control a unit from the terminal |
| `npm run manifest` | validate `soundbase-plugin.json` against the contract schema |
| `npm run pack:release` | build the zip users install, and boot-check it |
| `npm run bump <x.y.z>` | move the version in every file that carries it; tag and push to release |

Environment knobs, mainly for tests and CI: `SB_ADTQ_SIMULATE=1` (the
simulated unit), `SB_ADTQ_SLP_PORT` (an SLP port other than 8427),
`SB_ADTQ_NO_MULTICAST=1`, `SB_ADTQ_NO_DISCOVERY=1`, `SB_ADTQ_HOST` (smoke
check against a unit).

## Layout

```
soundbase-plugin.json   identity, the products, their layout and config fields
main.js                 shell bootstrap — never edited
adapter.js              the device on the contract: discovery, state, commands
driver/
  netutil.js            interface selection, address parsing
  acn/crypto.js         session key, AES-CTR, the block tag
  acn/pdu.js            ACN root / SDT / DMP codec and builders
  acn/slp.js            discovery request, controller advert, reply parser, the standing browse
  acn/session.js        the held-open SDT session: prologue, acks, NAKs, request/reply
  adtq/properties.js    the address map and value codecs
  adtq/band-ranges.js   the tunable ranges of every band
  adtq/network.js       the network settings
  adtq/alerts.js        the alerts and their settings
  adtq/packs.js         linked packs and their batteries
  adtq/device.js        typed reads and writes with read-back, the change feed
  fake/fake-adtq.js     a fake unit on the same wire, for tests and the simulator
__tests__/              vectors, driver against the fake, adapter through the shell
scripts/                adtq CLI, smoke, doctor, manifest, rename, bump, pack
docs/                   the SDK guide set, plus adtq-protocol.md and adtq-properties.md
```

## Licence

Business Source License 1.1 — see `LICENSE`. No Shure software is included or
required.
