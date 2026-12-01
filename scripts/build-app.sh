#!/bin/sh
# Builds "Simulator Tools.app" and dist/Simulator-Tools.dmg.
#
#   sh scripts/build-app.sh               bundles the node already on this Mac
#                                         (runs on this Mac's chip type only)
#   sh scripts/build-app.sh --universal   downloads the current Node LTS for Apple
#                                         silicon and Intel from nodejs.org, checks
#                                         its checksums and joins them (used for releases)
#
# Needs Xcode. VERSION overrides the version from package.json.
set -eu

ROOT=$(cd "$(dirname "$0")/.." && pwd)
DIST="$ROOT/dist"
WORK="$DIST/work"
APP="$DIST/Simulator Tools.app"
RES="$APP/Contents/Resources"
NODE_MAJOR=${NODE_MAJOR:-22}
VERSION=${VERSION:-$(node -p 'require(process.argv[1]).version' "$ROOT/package.json")}

rm -rf "$DIST"
mkdir -p "$WORK" "$APP/Contents/MacOS" "$RES/app/scripts" "$RES/app/build"

echo "==> Node"
if [ "${1:-}" = "--universal" ]; then
  BASE="https://nodejs.org/dist/latest-v${NODE_MAJOR}.x"
  curl -fsSL "$BASE/SHASUMS256.txt" -o "$WORK/SHASUMS256.txt"
  for arch in arm64 x64; do
    name=$(grep -o "node-v[0-9.]*-darwin-$arch\.tar\.gz" "$WORK/SHASUMS256.txt" | head -1)
    echo "    $name"
    curl -fsSL "$BASE/$name" -o "$WORK/$name"
    (cd "$WORK" && grep " $name\$" SHASUMS256.txt | shasum -a 256 -c - >/dev/null)
    tar -xzf "$WORK/$name" -C "$WORK"
    cp "$WORK/${name%.tar.gz}/bin/node" "$WORK/node-$arch"
    cp "$WORK/${name%.tar.gz}/LICENSE" "$WORK/NODE_LICENSE"
  done
  lipo -create "$WORK/node-arm64" "$WORK/node-x64" -output "$WORK/node"
else
  NODE_BIN=$(command -v node)
  cp -L "$NODE_BIN" "$WORK/node"
  NODE_HOME=$(cd "$(dirname "$(readlink -f "$NODE_BIN")")/.." && pwd)
  if [ -f "$NODE_HOME/LICENSE" ]; then cp "$NODE_HOME/LICENSE" "$WORK/NODE_LICENSE"; fi
fi
ARCHS=$(lipo -archs "$WORK/node")
echo "    $("$WORK/node" --version) for: $ARCHS"

echo "==> Launcher"
for arch in $ARCHS; do
  xcrun swiftc -O -target "$arch-apple-macos13.0" -o "$WORK/launcher-$arch" "$ROOT/macos/main.swift"
done
lipo -create "$WORK"/launcher-* -output "$APP/Contents/MacOS/SimulatorTools"

echo "==> App bundle (version $VERSION)"
sed "s/__VERSION__/$VERSION/g" "$ROOT/macos/Info.plist" > "$APP/Contents/Info.plist"
cp "$ROOT/macos/AppIcon.icns" "$RES/AppIcon.icns"
cp "$WORK/node" "$RES/node"
if [ -f "$WORK/NODE_LICENSE" ]; then cp "$WORK/NODE_LICENSE" "$RES/NODE_LICENSE.txt"; fi
cp -R "$ROOT/server.js" "$ROOT/package.json" "$ROOT/README.md" "$ROOT/lib" "$ROOT/public" "$ROOT/shim" "$RES/app/"
cp "$ROOT/scripts/undo-mac-network.sh" "$RES/app/scripts/"

echo "==> Network helper for the simulator"
# Built after the source was copied, so it's newer and the app never needs to compile it.
SDK=$(xcrun --sdk iphonesimulator --show-sdk-path)
xcrun --sdk iphonesimulator clang -dynamiclib -O2 -arch arm64 -arch x86_64 -mios-simulator-version-min=14.0 \
  -isysroot "$SDK" -install_name @rpath/netshim.dylib \
  -o "$RES/app/build/netshim.dylib" "$RES/app/shim/netshim.c"

echo "==> Signing (ad-hoc)"
codesign --force --sign - "$APP"
codesign --verify --strict "$APP"

echo "==> Disk image"
mkdir -p "$WORK/dmg"
ditto "$APP" "$WORK/dmg/Simulator Tools.app"
ln -s /Applications "$WORK/dmg/Applications"
for attempt in 1 2 3; do # hdiutil is sometimes "busy" on build machines
  if hdiutil create -quiet -volname "Simulator Tools" -srcfolder "$WORK/dmg" -ov -format UDZO "$DIST/Simulator-Tools.dmg"; then break; fi
  if [ "$attempt" = 3 ]; then exit 1; fi
  sleep 5
done
rm -rf "$WORK"

echo "Done:"
echo "  $APP"
echo "  $DIST/Simulator-Tools.dmg ($(du -h "$DIST/Simulator-Tools.dmg" | cut -f1))"
