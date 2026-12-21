"use strict";

const fs = require("node:fs");
const path = require("node:path");

// doimus-battery-notes — read-only battery monitor. It mirrors the hub's
// battery-powered devices, flags low and replace-soon levels, detects a
// replacement when the level jumps back up, and publishes one virtual card.
// It never commands a device.

const STATUS_ID = "doimus-battery-notes";
const DATA_FILE = "doimus-battery-notes.json";
const REPLACEMENT_JUMP = 20;

const STATUS_UI = {
  sections: [
    {
      rows: [
        { type: "value", key: "status_text", label: "Status" },
        { type: "value", key: "low_count", label: "Low batteries" },
        { type: "value", key: "soon_count", label: "Replace soon" },
        { type: "value", key: "tracked_count", label: "Tracked devices" },
        { type: "value", key: "details", label: "Battery details", format: "long_text" },
      ],
    },
  ],
};

let state = null;

function log(level, message) {
  if (state && state.api && typeof state.api.log === "function") {
    state.api.log(level, `[Battery Notes] ${message}`);
  }
}

function dataFile() {
  const dir = process.env.DOIMUS_DATA || path.join(process.env.HOME || ".", ".doimus");
  return path.join(dir, DATA_FILE);
}

function loadData() {
  try {
    const saved = JSON.parse(fs.readFileSync(dataFile(), "utf8"));
    return {
      enabled: typeof saved.enabled === "boolean" ? saved.enabled : true,
      devices: saved.devices && typeof saved.devices === "object" ? saved.devices : {},
    };
  } catch {
    return { enabled: true, devices: {} };
  }
}

function saveData(data) {
  const file = dataFile();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    log("warn", `could not persist battery data: ${error.message}`);
  }
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function num(value, fallback) {
  if (value === "" || value === null || value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function readConfig(raw) {
  const cfg = raw && typeof raw === "object" ? raw : {};
  const low = clamp(num(cfg.low_threshold_percent, 20), 1, 100);
  const soon = clamp(num(cfg.soon_threshold_percent, 30), low, 100);
  const list = Array.isArray(cfg.excludedDevices) ? cfg.excludedDevices : [];
  return {
    lowThreshold: low,
    soonThreshold: soon,
    excluded: new Set(list.map((v) => String(v).trim()).filter(Boolean)),
  };
}

function noteMirror(current, device) {
  const id = device && (device.id || device.deviceId);
  if (!id || id === STATUS_ID) return null;
  let entry = current.mirror.get(id);
  if (!entry) {
    entry = { id, name: "", type: "", room: "", capabilities: [], state: {}, virtual: false };
    current.mirror.set(id, entry);
  }
  if (device.name !== undefined) entry.name = String(device.name);
  if (device.type !== undefined) entry.type = String(device.type);
  if (typeof device.room === "string") entry.room = device.room.trim();
  if (device.metadata && device.metadata.virtual !== undefined) {
    entry.virtual = Boolean(device.metadata.virtual);
  }
  if (Array.isArray(device.capabilities)) entry.capabilities = device.capabilities.slice();
  if (device.state && typeof device.state === "object") {
    for (const [key, value] of Object.entries(device.state)) {
      if (value !== null && value !== undefined) entry.state[key] = value;
    }
  }
  return entry;
}

function batteryInfo(entry) {
  if (!entry || entry.virtual || entry.id === STATUS_ID) return null;
  const hasCap = (key) => entry.capabilities.includes(key);
  const hasState = (key) => Object.prototype.hasOwnProperty.call(entry.state, key);
  if (!hasCap("battery") && !hasCap("battery_low") && !hasState("battery") && !hasState("battery_low")) {
    return null;
  }
  let level = null;
  if (entry.state.battery !== undefined && entry.state.battery !== null && entry.state.battery !== "") {
    const n = Number(entry.state.battery);
    if (Number.isFinite(n)) level = clamp(Math.round(n), 0, 100);
  }
  const lowFlag = entry.state.battery_low === true;
  if (level === null && !lowFlag) return null;
  return { level, lowFlag };
}

function labelFor(entry) {
  return [entry.room, entry.name || entry.id].filter(Boolean).join(" · ");
}

function formatDate(timestamp) {
  if (!Number.isFinite(timestamp)) return "";
  return new Date(timestamp).toISOString().slice(0, 10);
}

function statusLabel(status) {
  if (status === "low") return "low";
  if (status === "soon") return "replace soon";
  return "OK";
}

function viewFor(current) {
  const now = Number(current.now());
  const cfg = current.cfg;
  const items = [];
  let changed = false;

  for (const entry of current.mirror.values()) {
    if (cfg.excluded.has(entry.id)) continue;
    const info = batteryInfo(entry);
    if (!info) continue;
    let record = current.data.devices[entry.id];
    if (!record) {
      record = { firstSeenAt: now, lastLevel: null, replacedAt: null };
      current.data.devices[entry.id] = record;
      changed = true;
    }
    if (info.level !== null) {
      const previous = record.lastLevel;
      if (previous !== null && previous !== undefined &&
          info.level >= previous + REPLACEMENT_JUMP) {
        record.replacedAt = now;
        log("info", `${labelFor(entry)}: battery level rose ${previous}% → ${info.level}% — marked as replaced`);
      }
      if (record.lastLevel !== info.level) {
        record.lastLevel = info.level;
        changed = true;
      }
    }
    let status = "ok";
    if (info.lowFlag || (info.level !== null && info.level <= cfg.lowThreshold)) status = "low";
    else if (info.level !== null && info.level <= cfg.soonThreshold) status = "soon";
    items.push({ entry, info, record, status, label: labelFor(entry) });
  }

  if (changed) saveData(current.data);

  const rank = { low: 0, soon: 1, ok: 2 };
  items.sort((a, b) =>
    rank[a.status] - rank[b.status] ||
    (a.info.level === null ? 999 : a.info.level) - (b.info.level === null ? 999 : b.info.level) ||
    a.label.localeCompare(b.label));

  const low = items.filter((item) => item.status === "low");
  const soon = items.filter((item) => item.status === "soon");
  const knownLevels = items.map((item) => item.info.level).filter((v) => v !== null);
  return {
    items,
    low,
    soon,
    lowCount: low.length,
    soonCount: soon.length,
    trackedCount: items.length,
    lowest: knownLevels.length ? Math.min(...knownLevels) : null,
  };
}

function nameList(items) {
  const names = items.map((item) => item.entry.name || item.entry.id);
  if (!names.length) return "";
  const shown = names.slice(0, 2).join(", ");
  return names.length > 2 ? `${shown} +${names.length - 2} more` : shown;
}

function subtitleFor(current, view) {
  if (!current.enabled) return "Paused — battery monitoring is off";
  if (!view.trackedCount) return "No battery readings yet";
  if (view.lowCount > 0) {
    return `${view.lowCount} batter${view.lowCount === 1 ? "y" : "ies"} low — ${nameList(view.low)}`;
  }
  if (view.soonCount > 0) {
    return `${view.soonCount} batter${view.soonCount === 1 ? "y" : "ies"} below ${current.cfg.soonThreshold}% — ${nameList(view.soon)}`;
  }
  return `All ${view.trackedCount} batter${view.trackedCount === 1 ? "y" : "ies"} OK`;
}

function statusTextFor(current, view) {
  if (!current.enabled) return "Battery monitoring paused";
  if (!view.trackedCount) return "Waiting for battery devices";
  if (view.lowCount > 0) {
    return `${view.lowCount} batter${view.lowCount === 1 ? "y needs" : "ies need"} replacing`;
  }
  if (view.soonCount > 0) {
    return `${view.soonCount} batter${view.soonCount === 1 ? "y" : "ies"} below ${current.cfg.soonThreshold}%`;
  }
  return `All batteries healthy — ${view.trackedCount} tracked`;
}

function detailsFor(current, view) {
  if (!view.items.length) return "No devices report a battery level yet.";
  const lines = view.items.map(({ entry, info, record, status }) => {
    const head = info.level === null ? "battery low" : `${info.level}%`;
    let line = `${labelFor(entry)}: ${head} — ${statusLabel(status)}`;
    if (record && record.replacedAt) line += ` · replaced ${formatDate(record.replacedAt)}`;
    return line;
  });
  return lines.join("\n");
}

function buildState(current, view) {
  return {
    on: current.enabled,
    status_text: statusTextFor(current, view),
    low_count: view.lowCount,
    soon_count: view.soonCount,
    tracked_count: view.trackedCount,
    lowest_battery: view.lowest === null ? "" : view.lowest,
    low_devices: view.low.map((item) => item.entry.name || item.entry.id).join(", "),
    details: detailsFor(current, view),
  };
}

function statusDevice(statePatch, subtitle) {
  return {
    id: STATUS_ID,
    name: "Battery Notes",
    type: "sensor",
    capabilities: ["on"],
    state: statePatch,
    metadata: {
      virtual: true,
      kind: "intelligence",
      icon: "sensor",
      subtitle,
      ui: STATUS_UI,
    },
  };
}

function publish(current) {
  if (!current || current.stopped) return;
  const view = viewFor(current);
  const patch = buildState(current, view);
  current.api.updateDeviceState(STATUS_ID, patch);
  const subtitle = subtitleFor(current, view);
  if (subtitle !== current.subtitle) {
    current.subtitle = subtitle;
    current.api.registerDevice(statusDevice(patch, subtitle));
  }
}

function start(config, api) {
  stop();
  const runtime = (typeof api.getConfig === "function" && api.getConfig()) || config;
  const cfg = readConfig(runtime);
  const data = loadData();
  state = {
    api,
    cfg,
    data,
    enabled: data.enabled,
    mirror: new Map(),
    subtitle: null,
    disposers: [],
    stopped: false,
    now: () => Date.now(),
  };

  const initialPatch = {
    on: state.enabled,
    status_text: state.enabled ? "Waiting for battery devices" : "Battery monitoring paused",
    low_count: 0,
    soon_count: 0,
    tracked_count: 0,
    lowest_battery: "",
    low_devices: "",
    details: "No devices report a battery level yet.",
  };
  state.api.registerDevice(statusDevice(
    initialPatch,
    state.enabled ? "Waiting for battery devices" : "Paused — battery monitoring is off",
  ));

  state.disposers.push(
    api.onCommand((id, key, value) => {
      const current = state;
      if (!current || current.stopped || id !== STATUS_ID || key !== "on") return;
      current.enabled = Boolean(value);
      current.data.enabled = current.enabled;
      saveData(current.data);
      publish(current);
      log("info", current.enabled ? "Battery monitoring enabled from the app" : "Battery monitoring paused from the app");
    }),
  );

  state.disposers.push(
    api.onAction((action) => {
      const current = state;
      if (action !== "testConfig") throw new Error(`unknown action: ${action}`);
      if (!current) return { ok: false, message: "Plugin is not running." };
      if (!current.enabled) {
        return { ok: false, message: "Battery monitoring is paused — switch it on first." };
      }
      const view = viewFor(current);
      if (!view.trackedCount) {
        return { ok: false, message: "No devices report a battery level yet. Check the hub's device list." };
      }
      return {
        ok: true,
        message: `Tracking ${view.trackedCount} battery device${view.trackedCount === 1 ? "" : "s"}: ${view.lowCount} low, ${view.soonCount} replace soon.`,
      };
    }),
  );

  state.disposers.push(
    api.onDeviceSnapshot((devices) => {
      const current = state;
      if (!current || current.stopped) return;
      current.mirror.clear();
      for (const device of Array.isArray(devices) ? devices : []) noteMirror(current, device);
      log("info", `Mirrored ${current.mirror.size} devices from the hub snapshot`);
      publish(current);
    }),
  );

  state.disposers.push(
    api.onDeviceEvent((event) => {
      const current = state;
      if (!current || current.stopped) return;
      const entry = noteMirror(current, event);
      if (entry && batteryInfo(entry)) publish(current);
    }),
  );

  api.subscribeDeviceEvents();
}

function setConfig(config) {
  const api = state && state.api;
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (!state) return;
  const current = state;
  current.stopped = true;
  while (current.disposers.length) current.disposers.pop()();
  if (state === current) state = null;
}

function __tick() {
  publish(state);
}
function __setNow(fn) {
  if (state) state.now = fn || (() => Date.now());
}
function __status() {
  if (!state) return null;
  return { tracked: state.mirror.size, enabled: state.enabled };
}

module.exports = { start, setConfig, stop, __tick, __setNow, __status };
