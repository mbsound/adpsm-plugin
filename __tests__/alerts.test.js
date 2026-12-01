// Alerts: what raises one, the settings that switch a kind off, and a linked pack's battery
// read from the pack. Against the fake; the pack route has not been run on hardware.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { AdtqDevice } from '../driver/adtq/device.js';
import { FakeAdtq } from '../driver/fake/fake-adtq.js';
import { ADDR, ALERT_KINDS, FAULTS, OBJ, alertSettings, batteryAlert, buildAlerts } from '../driver/adtq/alerts.js';
import { PackMonitor, decodeBattery } from '../driver/adtq/packs.js';
import { chanAddr } from '../driver/adtq/properties.js';
import { PRODUCT, SIM_DEVICE_ID, createMonitoringAdapter, getSimulator, shutdownDiscovery } from '../adapter.js';

const FAST = { advertGapMs: 5, joinDelayMs: 50, writeGateMs: 50, connectTimeoutMs: 5000, requestTimeoutMs: 150 };
const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const waitFor = async (fn, ms, what) => {
  const until = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > until) assert.fail(`timed out waiting for ${what}`);
    await settle(40);
  }
};
const ALL = alertSettings({});
const EVERYTHING = Object.fromEntries(ALERT_KINDS.map((k) => [k.id, true]));

async function connect(t) {
  const fake = new FakeAdtq({});
  await fake.listen();
  t.after(() => fake.stop());
  const device = new AdtqDevice({ host: '127.0.0.1', slpPort: fake.slpPort, multicast: false, unicastSlp: true, session: FAST });
  t.after(() => device.close());
  await device.connect();
  return { fake, device };
}

test('every kind of alert has a checkbox in the plugin settings, with the same default', () => {
  const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
  const boxes = manifest.pluginConfigFields.filter((f) => f.type === 'checkbox' && f.id.startsWith('alert'));
  assert.deepEqual(boxes.map((f) => [f.id, f.default]), ALERT_KINDS.map((k) => [k.configId, k.default]));
  assert.deepEqual(alertSettings({ alertPackBattery: false, alertLimiter: true }), { ...ALL, packBattery: false, limiter: true });
  assert.equal(ALL.limiter, false);
  assert.equal(ALL.rfMuted, false);
});

test('a pack battery alerts as the vendor software does: bars known and at or below the threshold', () => {
  assert.equal(batteryAlert({ bars: 3, percent: 60 }), null);
  assert.equal(batteryAlert({ bars: 2, percent: 30 }), null, 'above the default threshold of 1');
  assert.deepEqual(batteryAlert({ bars: 1, percent: 15 }), { severity: 'warning', text: '1 bar of 5, 15%' });
  assert.deepEqual(batteryAlert({ bars: 0 }), { severity: 'critical', text: '0 of 5 bars' });
  // the threshold is a setting, 0 to 4 bars
  assert.equal(batteryAlert({ bars: 2 }, 2).severity, 'warning');
  assert.equal(batteryAlert({ bars: 1 }, 0), null);
  assert.equal(alertSettings({}).packBatteryBars, 1);
  assert.equal(alertSettings({ alertPackBatteryBars: 3 }).packBatteryBars, 3);
  assert.equal(alertSettings({ alertPackBatteryBars: 9 }).packBatteryBars, 1, 'outside 0-4: the default');
  // a pack that does not know its level (255) raises nothing, whatever else it reports
  assert.equal(batteryAlert(null), null);
  assert.equal(batteryAlert({ type: 'Li-ion', percent: 5 }), null);
  assert.deepEqual(decodeBattery({ 0x010f0003: Buffer.from([255]), 0x010f000d: Buffer.from([254]) }), null);
  assert.deepEqual(decodeBattery({ 0x010f0003: Buffer.from([2]), 0x010f000d: Buffer.from([37]), 0x010f0002: Buffer.from([4]) }), { bars: 2, percent: 37, type: 'Li-ion' });
  const manifest = JSON.parse(readFileSync(new URL('../soundbase-plugin.json', import.meta.url), 'utf8'));
  const field = manifest.pluginConfigFields.find((f) => f.id === 'alertPackBatteryBars');
  assert.deepEqual([field.type, field.default, field.min, field.max], ['number', 1, 0, 4]);
});

test('a healthy unit raises nothing; each condition raises its own alert, by a stable id', async (t) => {
  const { fake, device } = await connect(t);
  const state = { device: { name: 'Mons A' }, channels: { 1: { name: 'Vox', muted: false }, 2: { name: 'Gtr', muted: true } } };
  const read = async (settings = EVERYTHING) => buildAlerts({ sources: (await device.readAlertSources(settings, { scanLinks: true })).sources, state, settings, unit: '"Mons A"' });
  assert.deepEqual(await read(), [{ id: 'rf-muted-ch2', severity: 'info', message: 'RF is muted on channel 2 ("Gtr").' }]);
  fake.props.set(FAULTS.find((f) => f.key === 'power').addr, Buffer.from([1]));
  fake.props.set(ADDR.EXT_DC_STATUS, Buffer.from([1]));
  fake.props.set(chanAddr(1, OBJ.OVERLOAD_R), Buffer.from([1]));
  fake.props.set(chanAddr(3, OBJ.LIMITER), Buffer.from([1]));
  fake.props.set(chanAddr(4, OBJ.FREQ_COMPAT), Buffer.from([0]));
  state.device.danteNameConflict = true;
  const raised = await read();
  assert.deepEqual(raised.map((w) => [w.id, w.severity]), [
    ['fault-power', 'critical'], ['external-power', 'warning'], ['dante-name-conflict', 'warning'],
    ['audio-overload-ch1', 'warning'], ['rf-muted-ch2', 'info'], ['limiter-ch3', 'info'], ['frequency-not-compatible-ch4', 'warning'],
  ]);
  assert.match(raised[3].message, /Audio input overload on channel 1 \("Vox"\), right\./);
  // with the defaults the limiter and RF-mute kinds are off, and what is off is not even read
  const before = fake.counters.gets;
  assert.deepEqual((await read(ALL)).map((w) => w.id), ['fault-power', 'external-power', 'dante-name-conflict', 'audio-overload-ch1', 'frequency-not-compatible-ch4']);
  const defaultReads = fake.counters.gets - before;
  await read({ ...Object.fromEntries(ALERT_KINDS.map((k) => [k.id, false])), unitFault: true });
  assert.equal(fake.counters.gets - before - defaultReads, FAULTS.length, 'only the fault flags when only faults are wanted');
  // the whole unit muted says so once, not once per channel
  fake.props.set(ADDR.DEVICE_RF_MUTE, Buffer.from([1]));
  assert.deepEqual((await read()).filter((w) => w.id.startsWith('rf-muted')).map((w) => w.id), ['rf-muted-unit']);
});

test('linked packs are listed per channel; an offline one raises an alert, and its battery is read from the pack', async (t) => {
  const { fake, device } = await connect(t);
  const stevens = await fake.addPack({ channel: 1, slot: 0, name: 'Mr Stevens', bars: 4, percent: 85, minutes: 320 });
  const charlie = await fake.addPack({ channel: 4, slot: 2, name: 'Charlies IEM', bars: 1, percent: 12, minutes: 28 });
  const { sources } = await device.readAlertSources(ALL, { scanLinks: true });
  assert.deepEqual(sources.channels[1].links, [{ slot: 0, cid: stevens.cid, name: 'Mr Stevens', online: true }]);
  assert.deepEqual(sources.channels[4].links, [{ slot: 2, cid: charlie.cid, name: 'Charlies IEM', online: true }]);
  assert.deepEqual(sources.channels[2].links, []);

  const monitor = new PackMonitor({ find: async (cid) => fake.packEndpoint(cid), session: { ...FAST, slpPort: fake.slpPort, multicast: false, unicastSlp: true }, readEveryMs: 100, retryMs: 100 });
  t.after(() => monitor.close());
  const online = () => Object.values(sources.channels).flatMap((ch) => ch.links).filter((l) => l.online).map((l) => ({ cid: l.cid, name: l.name }));
  await monitor.sync(online());
  assert.deepEqual(monitor.batteries().get(stevens.cid), { bars: 4, percent: 85, type: 'Li-ion' });
  const state = { device: {}, channels: { 4: { name: 'Drums' } } };
  const alerts = () => buildAlerts({ sources, state, batteries: monitor.batteries(), settings: ALL });
  assert.deepEqual(alerts(), [{ id: `pack-battery-${charlie.cid}`, severity: 'warning', message: 'Pack "Charlies IEM" on channel 4 ("Drums") is low on battery: 1 bar of 5, 12%. Change or charge its battery.' }]);

  // the pack pushes a change: no new read is needed
  charlie.setBattery({ bars: 0, percent: 3, minutes: 6 });
  await waitFor(() => monitor.batteries().get(charlie.cid)?.bars === 0, 2000, 'the pushed battery level');
  assert.equal(alerts()[0].severity, 'critical');
  // switched off in the settings: nothing
  assert.deepEqual(buildAlerts({ sources, state, batteries: monitor.batteries(), settings: { ...ALL, packBattery: false } }), []);

  // a pack that goes offline: the offline alert replaces the battery one, and its session is dropped
  charlie.setOnline(false);
  const after = (await device.readAlertSources(ALL)).sources;
  assert.equal(after.channels[4].links[0].online, false);
  const offline = buildAlerts({ sources: after, state, batteries: monitor.batteries(), settings: ALL });
  assert.deepEqual(offline.map((w) => w.id), [`pack-offline-${charlie.cid}`]);
  assert.match(offline[0].message, /Pack "Charlies IEM" linked to channel 4 \("Drums"\) is offline/);
  await monitor.sync([{ cid: stevens.cid, name: 'Mr Stevens' }]);
  assert.deepEqual([...monitor.batteries().keys()], [stevens.cid]);
});

test('a pack that cannot be found or joined has no reading and is left alone until the retry time', async (t) => {
  let asked = 0;
  const monitor = new PackMonitor({ find: async () => { asked += 1; return null; }, retryMs: 10_000 });
  t.after(() => monitor.close());
  const cid = 'ff2c86ca000011dda000000eddcccccc';
  await monitor.sync([{ cid, name: 'Ghost' }]);
  await monitor.sync([{ cid, name: 'Ghost' }]);
  assert.equal(asked, 1);
  assert.equal(monitor.status(cid), 'not advertised');
  assert.equal(monitor.batteries().size, 0);
  // advertised, but nothing answers the session request there
  const dead = new PackMonitor({ find: async () => ({ ip: '127.0.0.1', port: 9, cid: Buffer.from(cid, 'hex') }), session: { ...FAST, connectTimeoutMs: 300, multicast: false, unicastSlp: true }, retryMs: 10_000 });
  t.after(() => dead.close());
  await dead.sync([{ cid, name: 'Ghost' }]);
  assert.match(dead.status(cid), /^no session/);
});

test('through the adapter: warnings carry the alerts, change only when they change, and obey the settings', async (t) => {
  const open = async (config) => {
    const adapter = createMonitoringAdapter({ id: SIM_DEVICE_ID, product: PRODUCT, config: {} }, { pollIntervalMs: 500, ...config });
    const sets = [];
    adapter.onWarnings = (w) => sets.push(w);
    adapter.onState = () => {};
    await adapter.open();
    return { adapter, sets };
  };
  const { adapter, sets } = await open({});
  t.after(async () => { await adapter.close(); await shutdownDiscovery(); });
  const sim = getSimulator();
  const [packCid] = [...sim.packs.keys()];
  assert.deepEqual(sets.at(-1), [], 'the simulated unit and its pack are healthy');
  sim.packs.get(packCid).setRaw(0x010f0003, Buffer.from([1]));
  sim.setRaw(chanAddr(2, OBJ.OVERLOAD_L), Buffer.from([1]));
  const low = await waitFor(() => (sets.at(-1)?.length === 2 ? sets.at(-1) : null), 6000, 'the two alerts');
  assert.deepEqual(low.map((w) => w.id), [`pack-battery-${packCid}`, 'audio-overload-ch2']);
  assert.match(low[0].message, /Pack "Sim pack" on channel 1 \("Channel1"\) is low on battery: 1 bar of 5, 80%\./);
  const count = sets.length;
  await settle(1300); // two more refreshes with nothing new
  assert.equal(sets.length, count, 'the same set is not sent again');
  await adapter.close();

  const off = await open({ alertPackBattery: false, alertAudioOverload: false });
  t.after(() => off.adapter.close());
  await settle(1300);
  assert.deepEqual(off.sets.at(-1), []);
  assert.equal(off.adapter.packMonitor, null, 'no session with any pack when its alert is off');
});
