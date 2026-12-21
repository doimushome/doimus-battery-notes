"use strict";

const { test, describe, after } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../index.js");

const STATUS_ID = "doimus-battery-notes";
const T0 = Date.UTC(2026, 11, 19, 9, 0, 0);

const dirs = [];
const previousDataDir = process.env.DOIMUS_DATA;
after(() => {
  if (previousDataDir === undefined) delete process.env.DOIMUS_DATA;
  else process.env.DOIMUS_DATA = previousDataDir;
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true });
});

function freshDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "battery-notes-"));
  dirs.push(dir);
  process.env.DOIMUS_DATA = dir;
  return dir;
}

function harness(config, devices = []) {
  const h = {
    registered: [],
    updates: [],
    writes: [],
    disposed: 0,
    logs: [],
    subscribed: 0,
    handlers: { snapshot: null, event: null, command: null, action: null },
  };
  const slot = (name) => (fn) => {
    h.handlers[name] = fn;
    return () => {
      if (h.handlers[name] === fn) {
        h.handlers[name] = null;
        h.disposed++;
      }
    };
  };
  h.api = {
    registerDevice: (device) => h.registered.push(device),
    updateDeviceState: (id, state) => h.updates.push({ id, state: { ...state } }),
    setDeviceValue: (...args) => h.writes.push(args),
    subscribeDeviceEvents: () => {
      h.subscribed++;
      if (h.handlers.snapshot) h.handlers.snapshot(devices);
    },
    onDeviceSnapshot: slot("snapshot"),
    onDeviceEvent: slot("event"),
    onCommand: slot("command"),
    onAction: slot("action"),
    getConfig: () => config,
    log: (level, message) => h.logs.push({ level, message }),
  };
  h.emit = (ev) => h.handlers.event && h.handlers.event(ev);
  h.command = (...args) => h.handlers.command && h.handlers.command(...args);
  h.action = (...args) => h.handlers.action && h.handlers.action(...args);
  h.status = () => h.updates.filter((u) => u.id === STATUS_ID).pop().state;
  h.card = () => h.registered.filter((d) => d.id === STATUS_ID).pop();
  h.subtitle = () => h.card().metadata.subtitle;
  return h;
}

function device(id, room, name, state, capabilities) {
  return {
    id,
    name,
    type: "sensor",
    room,
    plugin_id: "test",
    capabilities: capabilities || ["battery", "battery_low"],
    state,
  };
}

function boot(config = {}, devices) {
  freshDataDir();
  const h = harness(config, devices);
  plugin.start(config, h.api);
  plugin.__setNow(() => T0);
  return h;
}

describe("virtual card and read-only contract", () => {
  test("registers one card with a switch, declarative rows and no device writes", () => {
    const h = boot({}, [
      device("motion-1", "Living room", "Motion sensor", { battery: 85, battery_low: false }),
    ]);
    const card = h.card();
    assert.strictEqual(card.metadata.virtual, true);
    assert.strictEqual(card.metadata.kind, "intelligence");
    assert.deepStrictEqual(card.capabilities, ["on"]);
    const rows = card.metadata.ui.sections[0].rows;
    assert.deepStrictEqual(
      rows.map((r) => [r.type, r.key]),
      [
        ["value", "status_text"],
        ["value", "low_count"],
        ["value", "soon_count"],
        ["value", "tracked_count"],
        ["value", "details"],
      ],
    );
    assert.strictEqual(rows[4].format, "long_text");
    assert.deepStrictEqual(h.writes, []);
    assert.strictEqual(h.subscribed, 1);
    plugin.stop();
  });

  test("a paused monitor stays paused across a restart and refuses to enable in testConfig", async () => {
    const h = boot({}, [
      device("motion-1", "Living room", "Motion sensor", { battery: 85 }),
    ]);
    h.command(STATUS_ID, "on", false);
    assert.strictEqual(h.status().on, false);
    assert.strictEqual(h.subtitle(), "Paused — battery monitoring is off");
    plugin.stop();

    const dir = process.env.DOIMUS_DATA;
    const restarted = harness({}, [
      device("motion-1", "Living room", "Motion sensor", { battery: 85 }),
    ]);
    plugin.start({}, restarted.api);
    assert.strictEqual(restarted.status().on, false);
    assert.strictEqual(restarted.subtitle(), "Paused — battery monitoring is off");
    const result = await restarted.action("testConfig");
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /paused/);
    plugin.stop();
    assert.ok(fs.existsSync(path.join(dir, "doimus-battery-notes.json")));
  });
});

describe("battery classification", () => {
  test("separates low, replace soon and OK batteries and lists them in the details", () => {
    const h = boot({ low_threshold_percent: 20, soon_threshold_percent: 30 }, [
      device("motion-1", "Living room", "Motion sensor", { battery: 12 }),
      device("door-1", "Hall", "Door sensor", { battery: 28 }),
      device("button-1", "Bedroom", "Button", { battery: 92 }),
    ]);
    const status = h.status();
    assert.strictEqual(status.low_count, 1);
    assert.strictEqual(status.soon_count, 1);
    assert.strictEqual(status.tracked_count, 3);
    assert.strictEqual(status.lowest_battery, 12);
    assert.strictEqual(status.status_text, "1 battery needs replacing");
    assert.strictEqual(h.subtitle(), "1 battery low — Motion sensor");
    assert.strictEqual(
      status.details,
      [
        "Living room · Motion sensor: 12% — low",
        "Hall · Door sensor: 28% — replace soon",
        "Bedroom · Button: 92% — OK",
      ].join("\n"),
    );
    plugin.stop();
  });

  test("counts a battery_low flag even when no percentage is reported", () => {
    const h = boot({}, [
      device("leak-1", "Bathroom", "Leak sensor", { battery_low: true }, ["battery_low"]),
    ]);
    assert.strictEqual(h.status().low_count, 1);
    assert.strictEqual(h.status().tracked_count, 1);
    assert.match(h.status().details, /Leak sensor: battery low — low/);
    assert.strictEqual(h.subtitle(), "1 battery low — Leak sensor");
    plugin.stop();
  });

  test("ignores virtual devices, devices without a battery and excluded devices", () => {
    const h = boot({ excludedDevices: ["motion-2"] }, [
      device("motion-1", "Living room", "Motion sensor", { battery: 90 }),
      device("motion-2", "Kitchen", "Excluded motion", { battery: 5 }),
      { id: "lamp", name: "Lamp", type: "light", room: "Living room", capabilities: ["on"], state: {} },
      {
        id: "other-intel",
        name: "Other intelligence",
        type: "sensor",
        room: "Living room",
        capabilities: ["on"],
        state: { battery: 1 },
        metadata: { virtual: true },
      },
    ]);
    assert.strictEqual(h.status().tracked_count, 1);
    assert.strictEqual(h.status().low_count, 0);
    assert.match(h.status().details, /Motion sensor: 90% — OK/);
    assert.doesNotMatch(h.status().details, /Excluded motion|Other intelligence/);
    plugin.stop();
  });

  test("updates on a live battery event and reports all healthy when nothing is low", () => {
    const h = boot({}, [
      device("motion-1", "Living room", "Motion sensor", { battery: 55 }),
      device("door-1", "Hall", "Door sensor", { battery: 80 }),
    ]);
    assert.strictEqual(h.subtitle(), "All 2 batteries OK");

    h.emit({
      deviceId: "door-1",
      state: { battery: 18, battery_low: true },
    });
    assert.strictEqual(h.status().low_count, 1);
    assert.strictEqual(h.status().tracked_count, 2);
    assert.strictEqual(h.subtitle(), "1 battery low — Door sensor");
    plugin.stop();
  });
});

describe("replacement detection", () => {
  test("a rise of 20 points or more marks the battery as replaced and persists the date", () => {
    const h = boot({}, [
      device("motion-1", "Living room", "Motion sensor", { battery: 12 }),
    ]);
    assert.strictEqual(h.status().low_count, 1);

    const later = T0 + 3 * 86400000;
    plugin.__setNow(() => later);
    h.emit({ deviceId: "motion-1", state: { battery: 96, battery_low: false } });

    assert.strictEqual(h.status().low_count, 0);
    assert.strictEqual(h.status().tracked_count, 1);
    assert.strictEqual(h.subtitle(), "All 1 battery OK");
    const expectedDate = new Date(later).toISOString().slice(0, 10);
    assert.match(h.status().details, new RegExp(`Motion sensor: 96% — OK · replaced ${expectedDate}`));
    assert.ok(h.logs.some((entry) => /marked as replaced/.test(entry.message)));

    plugin.stop();
    const restarted = harness({}, [
      device("motion-1", "Living room", "Motion sensor", { battery: 96 }),
    ]);
    plugin.start({}, restarted.api);
    assert.match(restarted.status().details, new RegExp(`replaced ${expectedDate}`));
    plugin.stop();
  });

  test("a small fluctuation does not count as a replacement", () => {
    const h = boot({}, [
      device("motion-1", "Living room", "Motion sensor", { battery: 60 }),
    ]);
    h.emit({ deviceId: "motion-1", state: { battery: 75 } });
    assert.doesNotMatch(h.status().details, /replaced/);
    assert.ok(!h.logs.some((entry) => /marked as replaced/.test(entry.message)));
    plugin.stop();
  });
});

describe("testConfig", () => {
  test("reports the counts and the low/soon breakdown", async () => {
    const h = boot({}, [
      device("motion-1", "Living room", "Motion sensor", { battery: 10 }),
      device("door-1", "Hall", "Door sensor", { battery: 25 }),
      device("button-1", "Bedroom", "Button", { battery: 90 }),
    ]);
    const result = await h.action("testConfig");
    assert.strictEqual(result.ok, true);
    assert.match(result.message, /Tracking 3 battery devices: 1 low, 1 replace soon\./);
    plugin.stop();
  });

  test("explains when no device reports a battery level", async () => {
    const h = boot({}, []);
    assert.strictEqual(h.status().status_text, "Waiting for battery devices");
    assert.strictEqual(h.subtitle(), "No battery readings yet");
    const result = await h.action("testConfig");
    assert.strictEqual(result.ok, false);
    assert.match(result.message, /No devices report a battery level yet/);
    plugin.stop();
  });
});

test("stop disposes handlers and ignores later events", () => {
  const h = boot({}, [
    device("motion-1", "Living room", "Motion sensor", { battery: 15 }),
  ]);
  plugin.stop();
  assert.strictEqual(h.disposed, 4);
  const before = h.updates.length;
  h.emit({ deviceId: "motion-1", state: { battery: 5 } });
  plugin.__tick();
  assert.strictEqual(h.updates.length, before);
});
