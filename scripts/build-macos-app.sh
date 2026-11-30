#!/usr/bin/env bash
set -euo pipefail

export TMPDIR="${TMPDIR:-/tmp}"
if [[ ! -w "$TMPDIR" ]]; then
  export TMPDIR=/tmp
fi

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="Agent Bridge"
RELEASE_DIR="$ROOT_DIR/release"
APP_BUNDLE="$RELEASE_DIR/$APP_NAME.app"
DMG_PATH="$RELEASE_DIR/$APP_NAME.dmg"
DMG_STAGE_DIR="$RELEASE_DIR/.dmg-stage"
CONTENTS_DIR="$APP_BUNDLE/Contents"
MACOS_DIR="$CONTENTS_DIR/MacOS"
RESOURCES_DIR="$CONTENTS_DIR/Resources"
APP_PAYLOAD_DIR="$RESOURCES_DIR/app"
ICONSET_DIR="$RELEASE_DIR/AppIcon.iconset"

INSTALL_TO_APPLICATIONS=false
BUILD_DMG=false
BUNDLE_NODE_BIN=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --install)
      INSTALL_TO_APPLICATIONS=true
      shift
      ;;
    --dmg)
      BUILD_DMG=true
      shift
      ;;
    --node-bin)
      if [[ $# -lt 2 ]]; then
        echo "Missing path argument for --node-bin" >&2
        exit 1
      fi
      BUNDLE_NODE_BIN="$2"
      shift 2
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

echo "==> Building TypeScript workspaces..."
cd "$ROOT_DIR"
npm run build

echo "==> Preparing $APP_BUNDLE..."
rm -rf "$APP_BUNDLE" "$ICONSET_DIR" "$DMG_STAGE_DIR"
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR" "$APP_PAYLOAD_DIR/packages/core" "$APP_PAYLOAD_DIR/packages/mcp-server" "$APP_PAYLOAD_DIR/packages/web"

echo "==> Compiling native macOS app (NSWindow + WKWebView + Menu Bar)..."
mkdir -p /tmp/swift-module-cache
swiftc -O \
  -module-cache-path /tmp/swift-module-cache \
  -framework Cocoa \
  -framework WebKit \
  "$ROOT_DIR/macos/AgentBridgeMenuBar.swift" \
  -o "$MACOS_DIR/AgentBridge"

cp "$ROOT_DIR/macos/Info.plist" "$CONTENTS_DIR/Info.plist"

echo "==> Generating AppIcon.icns from macos/app-icon.jpg..."
LOGO_SRC="$ROOT_DIR/macos/app-icon.jpg"
if [[ -f "$LOGO_SRC" ]]; then
  PNG_1024="$RELEASE_DIR/logo_1024.png"
  PNG_512="$RELEASE_DIR/logo_512.png"
  PNG_256="$RELEASE_DIR/logo_256.png"
  PNG_128="$RELEASE_DIR/logo_128.png"
  sips -s format png -z 1024 1024 "$LOGO_SRC" --out "$PNG_1024" >/dev/null
  sips -s format png -z 512 512   "$LOGO_SRC" --out "$PNG_512" >/dev/null
  sips -s format png -z 256 256   "$LOGO_SRC" --out "$PNG_256" >/dev/null
  sips -s format png -z 128 128   "$LOGO_SRC" --out "$PNG_128" >/dev/null

  node -e '
    const fs = require("fs");
    const chunks = [
      ["ic10", fs.readFileSync(process.argv[1])],
      ["ic09", fs.readFileSync(process.argv[2])],
      ["ic08", fs.readFileSync(process.argv[3])],
      ["ic07", fs.readFileSync(process.argv[4])],
    ].map(([type, data]) => {
      const buf = Buffer.alloc(8 + data.length);
      buf.write(type, 0, 4, "ascii");
      buf.writeUInt32BE(8 + data.length, 4);
      data.copy(buf, 8);
      return buf;
    });
    const body = Buffer.concat(chunks);
    const header = Buffer.alloc(8);
    header.write("icns", 0, 4, "ascii");
    header.writeUInt32BE(8 + body.length, 4);
    fs.writeFileSync(process.argv[5], Buffer.concat([header, body]));
  ' "$PNG_1024" "$PNG_512" "$PNG_256" "$PNG_128" "$RESOURCES_DIR/AppIcon.icns"

  rm -f "$PNG_1024" "$PNG_512" "$PNG_256" "$PNG_128"
fi

echo "==> Copying compiled app payload..."
cp "$ROOT_DIR/package.json" "$APP_PAYLOAD_DIR/package.json"
cp -R "$ROOT_DIR/node_modules" "$APP_PAYLOAD_DIR/node_modules"

cp "$ROOT_DIR/packages/core/package.json" "$APP_PAYLOAD_DIR/packages/core/package.json"
cp -R "$ROOT_DIR/packages/core/dist" "$APP_PAYLOAD_DIR/packages/core/dist"

cp "$ROOT_DIR/packages/mcp-server/package.json" "$APP_PAYLOAD_DIR/packages/mcp-server/package.json"
cp -R "$ROOT_DIR/packages/mcp-server/dist" "$APP_PAYLOAD_DIR/packages/mcp-server/dist"

cp "$ROOT_DIR/packages/web/package.json" "$APP_PAYLOAD_DIR/packages/web/package.json"
cp -R "$ROOT_DIR/packages/web/dist" "$APP_PAYLOAD_DIR/packages/web/dist"
cp -R "$ROOT_DIR/packages/web/public" "$APP_PAYLOAD_DIR/packages/web/public"

if [[ -n "$BUNDLE_NODE_BIN" ]]; then
  if [[ ! -x "$BUNDLE_NODE_BIN" ]]; then
    echo "Node binary not found or not executable: $BUNDLE_NODE_BIN" >&2
    exit 1
  fi
  echo "==> Bundling standalone Node.js runtime from $BUNDLE_NODE_BIN..."
  mkdir -p "$RESOURCES_DIR/runtime/bin"
  cp "$BUNDLE_NODE_BIN" "$RESOURCES_DIR/runtime/bin/node"
  chmod +x "$RESOURCES_DIR/runtime/bin/node"
fi

# Ad-hoc sign locally so macOS treats the bundle cleanly
codesign --force --deep --sign - "$APP_BUNDLE" >/dev/null 2>&1 || true

if [[ "$BUILD_DMG" == "true" ]]; then
  echo "==> Creating DMG image at $DMG_PATH..."
  rm -f "$DMG_PATH"
  mkdir -p "$DMG_STAGE_DIR"
  cp -R "$APP_BUNDLE" "$DMG_STAGE_DIR/$APP_NAME.app"
  ln -s /Applications "$DMG_STAGE_DIR/Applications"
  hdiutil create \
    -volname "$APP_NAME" \
    -srcfolder "$DMG_STAGE_DIR" \
    -ov \
    -format UDZO \
    "$DMG_PATH" >/dev/null
  rm -rf "$DMG_STAGE_DIR"
  echo "Done! DMG built at $DMG_PATH"
fi

if [[ "$INSTALL_TO_APPLICATIONS" == "true" ]]; then
  echo "==> Installing to /Applications/$APP_NAME.app..."
  rm -rf "/Applications/$APP_NAME.app"
  cp -R "$APP_BUNDLE" "/Applications/$APP_NAME.app"
  touch "/Applications/$APP_NAME.app"
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "/Applications/$APP_NAME.app" >/dev/null 2>&1 || true
  echo "Done! Installed at /Applications/$APP_NAME.app"
elif [[ "$BUILD_DMG" != "true" ]]; then
  echo "Done! Built at $APP_BUNDLE"
fi
