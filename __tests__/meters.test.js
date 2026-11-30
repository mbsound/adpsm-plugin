// The adapter's meter path: readings the unit pushes are reported with nothing asked for, and a
// unit that pushes none is read slowly, not ten times a second.

import test from 'node:test';
import assert from 'node:assert/strict';
import { PRODUCT, SIM_DEVICE_ID, createMonitoringAdapter, getSimulator, shutdownDiscovery } from '../adapter.js';

const settle = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function openAdapter(t, { meterEvents }) {
  const adapter = createMonitoringAdapter({ id: SIM_DEVICE_ID, product: PRODUCT, config: {} }, { simulate: true });
  const meters = [];
  adapter.onState = (key, value) => {
    if (key === 'meters') meters.push(value);
  };
  t.after(async () => {
    await adapter.close();
    await shutdownDiscovery();
  });
  // the simulator starts inside open(); set the knob as soon as it exists
  const opening = adapter.open();
  for (let i = 0; i < 200 && !getSimulator(); i += 1) await settle(5);
  getSimulator().meterEvents = meterEvents;
  await opening;
  return { adapter, meters, fake: getSimulator() };
}

test('pushed meters are reported every tick and the unit is asked for none', async (t) => {
  const { meters, fake } = await openAdapter(t, { meterEvents: true });
  await settle(700); // the first settings refresh is over; from here only meters move
  const gets = fake.counters.gets;
  meters.length = 0;
  await settle(1000);
  assert.ok(meters.length >= 6, `${meters.length} meter reports in a second`);
  assert.equal(fake.counters.gets, gets, 'no GETs while the unit pushes its meters');
  const last = meters.at(-1).channels;
  assert.equal(typeof last[1].af, 'number');
  assert.equal(typeof last[1].afR, 'number');
});

test('a unit that pushes no meters is read at most twice a second', async (t) => {
  const { meters, fake } = await openAdapter(t, { meterEvents: false });
  await settle(700);
  const gets = fake.counters.gets;
  meters.length = 0;
  await settle(2000);
  const asked = fake.counters.gets - gets;
  // 16 addresses a pass on an ADTQ, a pass every 500 ms at most: four or five passes in 2 s
  assert.ok(asked >= 32 && asked <= 80, `${asked} GETs in 2 s`);
  assert.ok(meters.length >= 2 && meters.length <= 5, `${meters.length} meter reports`);
  assert.deepEqual(meters.at(-1).channels[3], { af: -255, afR: -255 });
});
