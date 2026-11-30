// Identify and the network side (control port, Dante ports, Dante device settings), driver
// against the fake and through the adapter. The addresses and limits are the unit's device
// description; none has been exercised on a unit yet.

import test from 'node:test';
import assert from 'node:assert/strict';
import { AdtqDevice } from '../driver/adtq/device.js';
import { FakeAdtq } from '../driver/fake/fake-adtq.js';
import * as N from '../driver/adtq/network.js';
import { NETWORK_KEY, IDENTIFY_KEY, UNIT_KEY, PRODUCT, SIM_DEVICE_ID, createMonitoringAdapter, shutdownDiscovery } from '../adapter.js';

const FAST = { advertGapMs: 5, joinDelayMs: 50, writeGateMs: 50, connectTimeoutMs: 5000, requestTimeoutMs: 150 };

async function connect(t, options = {}) {
  const fake = new FakeAdtq(options);
  await fake.listen();
  t.after(() => fake.stop());
  const device = new AdtqDevice({ host: '127.0.0.1', slpPort: fake.slpPort, multicast: false, unicastSlp: true, session: FAST });
  t.after(() => device.close());
  await device.connect();
  return { fake, device };
}

test('subnet masks, and what each kind of network value accepts', () => {
  assert.equal(N.isSubnetMask('255.252.0.0'), true);
  assert.equal(N.isSubnetMask('255.255.255.255'), true);
  assert.equal(N.isSubnetMask('255.0.255.0'), false);
  assert.equal(N.isSubnetMask('0.0.0.0'), false);
  const by = (id) => N.NETWORK_PROP_BY_ID.get(id);
  assert.equal(N.networkValueError(by('staticIpAddress'), '10.1.2.3'), null);
  assert.match(N.networkValueError(by('staticIpAddress'), '10.1.2'), /IPv4/);
  assert.match(N.networkValueError(by('staticSubnetMask'), '255.0.255.0'), /subnet mask/);
  assert.equal(N.networkValueError(by('ipMode'), 'Static'), null);
  assert.match(N.networkValueError(by('ipMode'), 'Auto'), /DHCP, Static/);
  assert.equal(N.networkValueError(by('danteSampleRate'), 96000), null);
  assert.match(N.networkValueError(by('danteSampleRate'), 44100), /48000, 96000/);
  assert.equal(N.networkValueError(by('danteDeviceName'), 'ADTQ-Stage-Left'), null);
  assert.match(N.networkValueError(by('danteDeviceName'), '-bad'), /hyphen/);
  assert.match(N.networkValueError(by('danteDeviceName'), 'has space'), /letters/);
  assert.equal(N.networkValueError(by('danteLatency'), 0.25), null);
  assert.match(N.networkValueError(by('danteLatency'), 3), /0\.25, 0\.5, 1, 2, 5/);
});

test('the network block reads back decoded: control port, both Dante ports, Dante settings', async (t) => {
  const { device } = await connect(t);
  const { network, unanswered } = await device.readNetwork();
  assert.equal(unanswered, 0);
  assert.deepEqual(N.networkState(network), {
    control: { mac: '00:0e:dd:00:00:01', mode: 'DHCP', address: '127.0.0.1', subnet: '255.252.0.0', gateway: '0.0.0.0', staticAddress: '192.168.1.100', staticSubnet: '255.255.255.0', staticGateway: '0.0.0.0' },
    dantePrimary: { mac: '00:0e:dd:00:00:02', mode: 'DHCP', address: '169.254.10.2', subnet: '255.255.0.0', gateway: '0.0.0.0', staticAddress: '0.0.0.0', staticSubnet: '255.255.255.0', staticGateway: '0.0.0.0' },
    danteSecondary: { mac: '00:0e:dd:00:00:03', mode: 'DHCP', address: '172.31.10.2', subnet: '255.255.0.0', gateway: '0.0.0.0', staticAddress: '0.0.0.0', staticSubnet: '255.255.255.0', staticGateway: '0.0.0.0' },
    dante: { name: 'ADTQ-000001', nameConflict: false, networkMode: 'Redundant', latencyMs: 1, clockMaster: false, txFlows: 0, rxFlows: 0, sampleRate: 48000, encoding: 'PCM 24', locked: false, domain: 'None' },
  });
});

test('the MAC addresses are read once; the rest of the block is 30 reads', async (t) => {
  const { fake, device } = await connect(t);
  await device.readNetwork();
  const before = fake.counters.gets;
  const again = await device.readNetwork();
  assert.equal(fake.counters.gets - before, N.NETWORK_PROPS.length - 3);
  assert.equal(again.network.controlMac, '00:0e:dd:00:00:01');
});

test('a unit that sends its addresses low byte first is read and written the right way round', async (t) => {
  const { fake, device } = await connect(t, { ipLittleEndian: true });
  const { network } = await device.readNetwork();
  assert.equal(device.ipLittleEndian, true, "told from the control port's own address");
  assert.equal(network.controlAddress, '127.0.0.1');
  assert.equal(network.controlSubnet, '255.252.0.0');
  assert.deepEqual(await device.setNetworkProperty('staticIpAddress', '10.20.30.40'), { ok: true, value: '10.20.30.40', key: 'controlStaticAddress' });
  assert.deepEqual([...fake.props.get(0x01010105)], [40, 30, 20, 10]);
});

test('network writes are confirmed by read-back, and bad values never reach the unit', async (t) => {
  const { fake, device } = await connect(t);
  await device.readNetwork();
  assert.deepEqual(await device.setNetworkProperty('ipMode', 'Static'), { ok: true, value: 'Static', key: 'controlMode' });
  assert.deepEqual(await device.setNetworkProperty('staticSubnetMask', '255.252.0.0'), { ok: true, value: '255.252.0.0', key: 'controlStaticSubnet' });
  assert.deepEqual([...fake.props.get(0x01010106)], [255, 252, 0, 0]);
  assert.deepEqual(await device.setNetworkProperty('dantePrimaryStaticIpAddress', '10.9.8.7'), { ok: true, value: '10.9.8.7', key: 'dantePrimaryStaticAddress' });
  assert.deepEqual(await device.setNetworkProperty('danteSecondaryIpMode', 'Static'), { ok: true, value: 'Static', key: 'danteSecondaryMode' });
  assert.deepEqual(await device.setNetworkProperty('danteDeviceName', 'ADTQ-Mons'), { ok: true, value: 'ADTQ-Mons', key: 'danteName' });
  assert.deepEqual(await device.setNetworkProperty('danteSampleRate', 96000), { ok: true, value: 96000, key: 'danteSampleRate' });
  assert.deepEqual(await device.setNetworkProperty('danteEncoding', 'PCM 32'), { ok: true, value: 'PCM 32', key: 'danteEncoding' });
  assert.deepEqual(await device.setNetworkProperty('danteLatency', 0.25), { ok: true, value: 0.25, key: 'danteLatencyMs' });
  assert.deepEqual([...fake.props.get(0x01400304)], [0, 0, 0, 250], 'the unit holds microseconds');
  assert.deepEqual(await device.setNetworkProperty('danteNetworkMode', 'Switched'), { ok: true, value: 'Switched', key: 'danteNetworkMode' });
  const sets = fake.counters.sets;
  await assert.rejects(() => device.setNetworkProperty('staticIpAddress', '300.1.1.1'), /IPv4/);
  await assert.rejects(() => device.setNetworkProperty('staticSubnetMask', '255.0.255.0'), /subnet mask/);
  await assert.rejects(() => device.setNetworkProperty('controlMac', 'x'), /no network property/);
  assert.equal(fake.counters.sets, sets);
});

test('identify flashes the unit or one channel, and a change at the unit arrives as an EVENT', async (t) => {
  const { fake, device } = await connect(t);
  assert.deepEqual(await device.setIdentify(true), { ok: true, value: true });
  assert.equal((await device.readDevice()).identify, true);
  assert.deepEqual(await device.setIdentify(false), { ok: true, value: false });
  assert.deepEqual(await device.setChannelIdentify(3, true), { ok: true, value: true });
  const { channels } = await device.readChannels();
  assert.deepEqual([1, 2, 3, 4].map((ch) => channels[ch].identify), [false, false, true, false]);
  const changes = [];
  device.on('change', (c) => changes.push(c));
  fake.setRaw(0x01010101, Buffer.from([1])); // someone set the control port to Static on the panel
  fake.setRaw(0x01000021, Buffer.from([1]));
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.deepEqual(changes, [{ channel: null, key: 'controlMode', value: 'Static' }, { channel: null, key: 'identify', value: true }]);
});

test('through the adapter: the network state, a write, identify, and a refused value', async (t) => {
  const adapter = createMonitoringAdapter({ id: SIM_DEVICE_ID, product: PRODUCT, config: {} }, {});
  const state = {};
  adapter.onState = (key, value) => { state[key] = value; };
  t.after(async () => { await adapter.close(); await shutdownDiscovery(); });
  const opened = await adapter.open();
  const ids = opened.properties.map((p) => p.id);
  for (const id of ['identify', 'identifyChannel', 'ipMode', 'staticIpAddress', 'dantePrimaryIpMode', 'danteSecondaryStaticGateway', 'danteDeviceName', 'danteLatency']) assert.ok(ids.includes(id), id);
  assert.deepEqual(opened.properties.find((p) => p.id === 'ipMode').value, { type: 'enum', options: ['DHCP', 'Static'] });
  assert.deepEqual(opened.properties.find((p) => p.id === 'staticIpAddress').stateBinding, { key: NETWORK_KEY, path: ['control', 'staticAddress'] });
  assert.equal(state[NETWORK_KEY].control.address, '127.0.0.1');
  assert.equal(state[NETWORK_KEY].dante.sampleRate, 48000);
  await adapter.setProperty({ propertyId: 'staticIpAddress', value: '10.242.240.50' });
  assert.equal(state[NETWORK_KEY].control.staticAddress, '10.242.240.50');
  await adapter.setProperty({ propertyId: 'danteSampleRate', value: 96000 });
  assert.equal(state[NETWORK_KEY].dante.sampleRate, 96000);
  await adapter.setProperty({ propertyId: 'identify', value: true });
  assert.equal(state[UNIT_KEY].identify, true);
  await adapter.setProperty({ propertyId: 'identifyChannel', channelIndex: 2, value: true });
  assert.equal(state[IDENTIFY_KEY].channels[2], true);
  await assert.rejects(() => adapter.setProperty({ propertyId: 'staticSubnetMask', value: '255.0.0.255' }), (err) => err.status === 400 || /subnet mask/.test(String(err.detail ?? err.message)));
  await assert.rejects(() => adapter.setProperty({ propertyId: 'identify', value: 'yes' }), /true or false|identify/);
});
