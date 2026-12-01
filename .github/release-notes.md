Camera, network and location controls for the iOS Simulator, as a Mac app.

**Download:** `Simulator-Tools.dmg` below. It works on Apple silicon and Intel Macs with macOS 13 or later, and needs Xcode installed.

### Install
1. Open the .dmg and drag **Simulator Tools** into Applications.
2. The first time you open it, macOS says it can't check the app, because it isn't notarized by Apple. Click **Done**, open **System Settings › Privacy & Security**, scroll down and click **Open Anyway**. You only do this once.
   Or, in Terminal: `xattr -dr com.apple.quarantine "/Applications/Simulator Tools.app"`
3. The app opens its page in your browser and stays in the Dock. Click its icon to reopen the page. Quitting it puts every simulator back to normal.

### What it does
- **Camera:** take photos with your Mac's camera, or add images and videos, straight into the simulator's Photos library; save simulator screenshots.
- **Network:** Wi-Fi, 5G, LTE, 3G, weak signal or offline, for the selected simulator only. Requests really fail or slow down, while your Mac's own internet is never touched.
- **Location:** set the simulator's location from a map, a place search, coordinates or your current location.

Website: https://ghassenmallek.github.io/Simulator-tools/
