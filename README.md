# Simulator Tools

Camera, network and location controls for the iOS Simulator, as a Mac app or a small local web app. Every action applies only to the simulator selected at the top of the page:

- **Camera:** take a photo with your Mac's camera (or drop in an image or video). It goes straight into the simulator's Photos library, so you can test photo pickers without a real camera. You can also save a screenshot of the simulator.
- **Network:** switch the simulator between Wi-Fi, 5G, LTE, 3G, weak signal and offline. Apps on that simulator really lose or slow down their connection. Your Mac's internet and other simulators are not affected.
- **Location:** set the simulator's GPS position by clicking a map, dragging the pin, searching for a place, typing coordinates, or using your current location.

Website: <https://ghassenmallek.github.io/Simulator-tools/>

## Download the Mac app

Get `Simulator-Tools.dmg` from the [latest release](https://github.com/GhassenMallek/Simulator-tools/releases/latest). It runs on Apple silicon and Intel Macs with macOS 13 or later, and needs Xcode installed.

1. Open the .dmg and drag **Simulator Tools** into Applications.
2. The first time, macOS says it can't check the app, because it isn't notarized by Apple. Click **Done**, open **System Settings › Privacy & Security**, scroll down and click **Open Anyway**. You only do this once. Or run `xattr -dr com.apple.quarantine "/Applications/Simulator Tools.app"`.
3. The app opens its page in your browser and stays in the Dock: click its icon to reopen the page. Photos and screenshots are saved in `~/Library/Application Support/Simulator Tools/captures` (Dock menu › Show Photos & Screenshots).

## Run from source

Needs Xcode and Node.js 18 or newer. There are no dependencies to install.

```bash
git clone https://github.com/GhassenMallek/Simulator-tools.git
cd Simulator-tools
npm start
```

Your browser opens at <http://127.0.0.1:4747>. Use Chrome or Safari, because the camera and "Use my current location" need browser permission. Pick a simulator at the top. If it isn't running, click **Boot**. Press `Ctrl+C` in the terminal to stop the app; this also puts every simulator back to normal network.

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

Click **Reset network** when you're done. It removes the setting from the simulator. Apps that are still open keep working at full speed and are back to completely normal the next time they start. Quitting Simulator Tools resets every simulator it changed, and restarting a simulator also clears everything.

Limits:
- Web views (WKWebView) and Safari run their networking in separate Apple processes, so they stay online.
- Apps that check the connection type (`NWPathMonitor`, the connectivity_plus plugin) still see Wi-Fi. They notice "offline" when their requests fail, just as on a phone where Wi-Fi is connected but there's no internet.

### Leftover from the first version

The first version of this tool could limit the whole Mac's network (with `pf`/`dummynet`). If it was used, the Network panel shows a **Remove it** button that undoes it (macOS asks for your password). You can also run this from the project folder:

```bash
sudo sh scripts/undo-mac-network.sh
```

Restarting the Mac also clears it.

## Build the Mac app

```bash
sh scripts/build-app.sh               # uses the node on this Mac (its chip type only)
sh scripts/build-app.sh --universal   # downloads Node LTS for Apple silicon and Intel (used for releases)
```

This creates `dist/Simulator Tools.app` and `dist/Simulator-Tools.dmg`. The app is a small native launcher (`macos/main.swift`) with Node and this project inside. It's signed ad-hoc, not with a Developer ID, which is why macOS asks for "Open Anyway" the first time.

To publish a release, push a version tag. The [Release workflow](.github/workflows/release.yml) builds the universal app on GitHub and attaches the .dmg to a new release:

```bash
git tag v1.0.1 && git push origin v1.0.1
```

The website lives in `docs/` and is served by GitHub Pages.

## Files

- `server.js`: local server that runs `xcrun simctl` commands. It only listens on 127.0.0.1 and only accepts requests from its own page.
- `lib/relay.js`: the local relay that slows down connections for the 5G/LTE/3G/weak modes.
- `shim/netshim.c`: the library loaded into apps of the selected simulator (built into `build/`).
- `public/`: the web page (`index.html`, `app.js`, `styles.css`). The map uses Leaflet with OpenStreetMap tiles, and place search uses OpenStreetMap Nominatim. Both need internet.
- `scripts/undo-mac-network.sh`: removes the Mac-wide limit the first version could set.
- `scripts/build-app.sh`, `macos/`: build the Mac app (launcher, Info.plist, icon and the script that draws it).
- `docs/`: the website.
- `captures/`, `.state/`: photos and screenshots, and the current network mode of each simulator. Running from source they're in the project folder; the Mac app keeps them in `~/Library/Application Support/Simulator Tools`.
