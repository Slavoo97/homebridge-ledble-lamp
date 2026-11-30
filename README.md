# homebridge-ledble-lamp

[![npm](https://img.shields.io/npm/v/homebridge-ledble-lamp)](https://www.npmjs.com/package/homebridge-ledble-lamp)

HomeKit control for the cheap **Bluetooth RGB LED strip controllers that use the “LED LAMP” app** and advertise as **`LEDBLE-01-xxxx`**. Turn the strip on and off and set brightness and colour from the Home app, Siri, scenes and automations. Everything runs locally over Bluetooth LE. No cloud and no phone are involved.

## Supported controllers

The small inline “Bluetooth RGB controller” dongles sold on AliExpress, eBay and Temu, usually bundled with 5050 RGB strips. They come in white or black, with a DC jack on one end, a 4-pin `V+ G R B` output on the other and a sticker with a QR code for the app:

<p align="center">
  <img src="docs/controller.jpg" width="380" alt="Mini inline Bluetooth RGB controller in white and black, with DC jack input and a V+ G R B output">
  <br><sub>Typical product photo from an eBay listing</sub>
</p>

- Phone app: **LED LAMP** (iOS and Android)
- Bluetooth name: `LEDBLE-01-xxxx`
- BLE chip: AMICCOM (manufacturer ID `0x00C0`). The MAC address often looks like `C0:00:00:00:xx:xx`.
- Advertised service `FFB0`. Control goes through characteristic `FFE1` in service `FFE0`.
- Plain RGB only: no addressable pixels and no white channel.

**Check your controller** with a free BLE scanner such as [nRF Connect](https://www.nordicsemi.com/Products/Development-tools/nRF-Connect-for-mobile). Close the LED LAMP app first, then look for a device named `LEDBLE-01-…`. Note its MAC address, which you need for the config.

Other cheap controllers use different protocols and are **not** supported by this plugin:

| Name in the scanner | App | Use instead |
|---|---|---|
| `ELK-BLEDOM…`, `MELK…` | duoCo Strip, Lotus Lamp X | [homebridge-ledstrip-elk-bledom](https://github.com/xopyip/homebridge-ledstrip-elk-bledom) |
| `Triones…`, `LEDBLE…` with service `FFD5` or `FFE5` | Happy Lighting, Magic Home | [led-ble (Home Assistant)](https://github.com/Bluetooth-Devices/led-ble) |

## Features

- HomeKit Lightbulb with on/off, brightness, hue and saturation
- Keeps one Bluetooth connection open, so commands apply immediately. It reconnects automatically after power cuts or dropouts.
- Survives weak signal: the link tolerates 6‑second fades, failed attempts are retried with backoff, and the full state is resent if a command may have been lost
- Recovers when another program resets the Bluetooth adapter. Every noble-based program does that when it starts, and the strip's connection then dies without any notice.
- Shows **No Response** in the Home app after the strip has been unreachable for 2 minutes, for example when it is switched off at the wall
- The IR remote that came with the strip keeps working, but its changes are not reported back to HomeKit

## Why another plugin

These controllers look like the other “LEDBLE” devices, but their firmware has a quirk that breaks generic BLE stacks. Right after a connection is made, the controller sends an **unsolicited ATT *Exchange MTU Response*** (`03 17 00`). [noble](https://github.com/stoprocent/noble) treats it as the answer to whatever request is pending and then drops the real answer. Service discovery therefore never finishes, even though the link stays up:

```
host → strip   10 0100 ffff 0028      Read By Group Type (discover primary services)
strip → host   03 1700                Exchange MTU Response (nobody asked for it)
strip → host   11 06 0100 ffff e0ff   the real answer, dropped by noble ("no current command")
```

This is why general-purpose plugins such as Magic Blue never move the strip. They also use the wrong command set and the wrong characteristic handle. This plugin patches noble at runtime so that it skips the MTU exchange and ignores MTU responses it did not request. Discovery then takes under a second. The patch also covers another case. Plugins that bundle their own copy of noble, such as SwitchBot, see every Bluetooth connection in the Homebridge process and send their own MTU request on it.

## Requirements

- Homebridge 1.8 or newer, or 2.0
- Node.js 18 or newer
- Linux with a Bluetooth 4.0+ adapter. The built-in Bluetooth of a Raspberry Pi 3 or 4 works fine.
- In Docker: host networking and access to the Bluetooth adapter, for example `network_mode: host` and `privileged: true`
- For other platforms, see the noble [prerequisites](https://github.com/stoprocent/noble#prerequisites)

Tested on a Raspberry Pi 4 with its built-in Bluetooth, Homebridge 1.11 in the official `homebridge/homebridge` Docker image and Node.js 22.

## Installation

In the Homebridge UI, open **Plugins**, search for `homebridge-ledble-lamp` and click **Install**. Or install it from the command line in the Homebridge storage folder:

```bash
npm install homebridge-ledble-lamp
```

Then add the platform, either in the plugin settings in the Homebridge UI or in `config.json`, and restart Homebridge:

```json
{
  "platforms": [
    {
      "platform": "LedBle",
      "name": "LEDBLE",
      "devices": [
        { "name": "LED strip", "mac": "C0:00:00:00:12:34" }
      ]
    }
  ]
}
```

| Option | Default | Description |
|---|---|---|
| `name` | | Name of the light in the Home app |
| `mac` | | Bluetooth MAC address from the scanner |
| `keepConnected` | `true` | Keep the connection open for instant response. With `false` the plugin connects only to send a command, which is slower but leaves the controller free for the phone app. |

The strip appears in the Home app with your other Homebridge accessories. No separate pairing is needed.

## Troubleshooting

- **“not advertising” in the log.** The controller accepts only one connection at a time. Close the LED LAMP app, or turn Bluetooth off on the phone, and check that the strip has power.
- **Slow or unstable.** These controllers have very weak radios: −90 dBm at 4 m was measured where other devices showed −50 dBm. Keep the Homebridge host within a few metres. The plugin reconnects on its own, but each reconnect takes a few seconds. A command that had to wait more than 3 seconds for the connection is logged as “applied N s late”.
- **“the Bluetooth adapter was reset by another program” in the log.** Another plugin or a script using noble started and reset the adapter. The plugin reconnects and resends the current state, which takes a few seconds.
- **Details.** Turn on Homebridge debug mode to see connections, signal strength and every command sent.

## Protocol

All frames are 9 bytes, written without response to `FFE1`:

| Command | Bytes |
|---|---|
| On | `7e ff 04 01 ff ff ff ff ef` |
| Off | `7e ff 04 00 ff ff ff ff ef` |
| Colour | `7e ff 05 03 RR GG BB ff ef` |
| Brightness (0–100) | `7e ff 01 BB 00 ff ff ff ef` |

The command set was documented by [8none1/ledble-ledlamp](https://github.com/8none1/ledble-ledlamp) for Home Assistant. Effects (`7e ff 03 …`) and speed (`7e ff 02 …`) exist but are not exposed, because HomeKit has no matching control.

## Development

```bash
npm test
```

## License

MIT
