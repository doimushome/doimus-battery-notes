# doimus-battery-notes

A read-only Doimus battery monitor. It watches the battery-powered devices your
hub already exposes and turns their readings into one plain-language card:
which batteries are low, which should be replaced soon, and when a battery was
replaced.

It owns no hardware, commands nothing and talks to no cloud. It only reads the
hub's device mirror and publishes one virtual intelligence device.

## What it does

- Tracks every device that reports a `battery` level or a `battery_low` flag.
  Virtual devices and the plugin's own card are ignored.
- Classifies each battery as **low** (at or below the low threshold),
  **replace soon** (at or below the soon threshold) or **OK**.
- Detects a replacement when a battery level jumps up by 20 points or more,
  records the date and keeps it across restarts.
- Publishes **Battery Notes** with a master on/off switch, counts, the lowest
  reading and a collapsible per-device list.
- State keys for automations: `on`, `low_count`, `soon_count`,
  `tracked_count`, `lowest_battery`, `low_devices`, `status_text`, `details`.

Reading history is kept in `$DOIMUS_DATA/doimus-battery-notes.json` (mode
0600) with the per-device last level and replacement date, and the master
switch state.

## Setup

1. Install the plugin. It needs no credentials or configuration.
2. Assign rooms in the app if you want the room shown in the device list.
3. Open **Intelligence → Battery Notes**: the card lists tracked devices and
   flags anything low or due soon.
4. Optional: adjust the thresholds, or exclude a device under **Advanced**.

## Configuration

| Setting | Default | Meaning |
|---|---|---|
| Low battery threshold (%) | 20 | Batteries at or below this level are reported as low. |
| Replace soon threshold (%) | 30 | Batteries at or below this level are flagged for replacement soon. |
| Excluded devices | none | Device ids to ignore. |

## Limits

- Replacement dates are inferred from a level jump (20 points or more); a
  battery replaced while still at a high level is not detected.
- There are no manual per-device notes or replace-date editing yet; the list is
  read-only.
- Only devices that report `battery` or `battery_low` are tracked.
- Relative details are recalculated from device events; there is no polling.

## Development

```bash
npm test
node --check index.js
```

## Credits

Battery Notes referred to [HA-Battery-Notes](https://github.com/andrew-codechimp/HA-Battery-Notes)
(MIT) as a starting reference and was extended for Doimus with room-aware
labels, automatic replacement detection and a plain-language Intelligence
status card. The implementation was written independently for the Doimus
plugin SDK: no upstream source code or assets were copied. See [NOTICE](NOTICE).

## License

MIT — see [LICENSE.md](LICENSE.md).
