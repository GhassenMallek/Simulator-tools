# Simulator Tools

A small local web app for controlling the iOS Simulator from your browser. Every action applies only to the simulator selected at the top of the page:

- **Camera:** take a photo with your Mac's camera (or drop in an image or video). It goes straight into the simulator's Photos library, so you can test photo pickers without a real camera. You can also save a screenshot of the simulator.
- **Network:** switch the simulator between Wi-Fi, 5G, LTE, 3G, weak signal and offline. Apps on that simulator really lose or slow down their connection. Your Mac's internet and other simulators are not affected.
- **Location:** set the simulator's GPS position by clicking a map, dragging the pin, searching for a place, typing coordinates, or using your current location.

It needs Xcode and Node.js 18 or newer. It has no dependencies to install.

## Start it

```bash
git clone https://github.com/GhassenMallek/Simulator-tools.git
cd Simulator-tools
npm start
```

Your browser opens at <http://127.0.0.1:4747>. Use Chrome or Safari, because the camera and "Use my current location" need browser permission. Pick a simulator at the top. If it isn't running, click **Boot**. Press `Ctrl+C` in the terminal to stop the app.

To use other ports, run `PORT=4848 npm start`. The network relay uses the next port up (4748 by default).

## How the network modes work

The simulator has no network of its own; it uses your Mac's connection. So Simulator Tools works inside the selected simulator instead:

1. It builds a small library (`shim/netshim.c` → `build/netshim.dylib`) the first time it's needed.
2. When you pick a mode other than Wi-Fi, it tells **that simulator only** to load the library into every app it starts, using `launchctl setenv` inside the simulator. Apps that are already open restart once so the setting reaches them. Apps you start later, from the home screen, Xcode or `flutter run`, get it automatically.
3. The library reads the simulator's current mode from `.state/<simulator id>.mode`, so later switches happen instantly, even in the middle of a request:
   - **Offline:** DNS lookups fail and connections are refused, exactly like a phone with no network. In Flutter this shows up as "Failed host lookup"; in URLSession, as error -1004. Connections that are already open are cut.
   - **5G / LTE / 3G / Weak signal:** connections go through a local relay (`lib/relay.js`) that adds delay and limits speed.
   - **Wi-Fi:** normal speed.
4. The status bar also changes to match: Wi-Fi icon, 5G, LTE, 3G, one bar, or no service.

Servers running on your Mac (`localhost`, `127.0.0.1`, for example a dev backend) count as internet too, because a real phone can't reach them either.

| Mode         | Download   | Upload     | Delay (each way) |
|--------------|------------|------------|------------------|
| Wi-Fi        | normal     | normal     | none             |
| 5G           | 100 Mbit/s | 50 Mbit/s  | 10 ms            |
| LTE          | 50 Mbit/s  | 10 Mbit/s  | 50 ms            |
| 3G           | 780 kbit/s | 330 kbit/s | 100 ms           |
| Weak signal  | 240 kbit/s | 200 kbit/s | 400 ms           |
| Offline      | none       | none       | n/a              |

Click **Reset network** when you're done. It removes the setting from the simulator. Apps that are still open keep working at full speed and are back to completely normal the next time they start. Restarting the simulator also clears everything.

Limits:
- Web views (WKWebView) and Safari run their networking in separate Apple processes, so they stay online.
- Apps that check the connection type (`NWPathMonitor`, the connectivity_plus plugin) still see Wi-Fi. They notice "offline" when their requests fail, just as on a phone where Wi-Fi is connected but there's no internet.
- If you close Simulator Tools while a slow mode is on, apps go back to full speed. Offline mode keeps working without the app running, until you reset it.

### Leftover from the first version

The first version of this tool could limit the whole Mac's network (with `pf`/`dummynet`). If it was used, the Network panel shows a **Remove it** button that undoes it (macOS asks for your password). You can also run this from the project folder:

```bash
sudo sh scripts/undo-mac-network.sh
```

Restarting the Mac also clears it.

## Files

- `server.js`: local server that runs `xcrun simctl` commands. It only listens on 127.0.0.1 and only accepts requests from its own page.
- `lib/relay.js`: the local relay that slows down connections for the 5G/LTE/3G/weak modes.
- `shim/netshim.c`: the library loaded into apps of the selected simulator (built into `build/`).
- `public/`: the web page (`index.html`, `app.js`, `styles.css`). The map uses Leaflet with OpenStreetMap tiles, and place search uses OpenStreetMap Nominatim. Both need internet.
- `scripts/undo-mac-network.sh`: removes the Mac-wide limit the first version could set.
- `captures/`: every photo you add and every screenshot you take is saved here.
- `.state/`: the current network mode of each simulator.
