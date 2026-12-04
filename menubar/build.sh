#!/bin/bash
# Builds "Telegram MCP.app" (menu bar only) into menubar/build/ and prints its path.
# For releases: ARCHS="arm64 x86_64" builds a universal app, OUT=<dir> builds it there instead,
# and VERSION=<x.y.z> sets the app's version (package.json's by default).
# MIN_SDK=<major> refuses an older macOS SDK (releases set 26: on macOS 26 an app linked against an
# older SDK keeps SwiftUI's old MenuBarExtra behaviour, and its panel floats mid-screen).
set -euo pipefail
cd "$(dirname "$0")"
if [ -n "${MIN_SDK:-}" ]; then
  SDK="$(xcrun --sdk macosx --show-sdk-version)"
  if [ "${SDK%%.*}" -lt "$MIN_SDK" ]; then
    echo "build.sh: this Xcode has the macOS $SDK SDK; this build needs $MIN_SDK or newer (select a newer Xcode)." >&2
    exit 1
  fi
fi
VERSION="${VERSION:-$(sed -n 's/^  "version": "\(.*\)",$/\1/p' ../package.json)}"
ARCHS="${ARCHS:-$(uname -m)}"
OUT="${OUT:-build}"
APP="$OUT/Telegram MCP.app"
BIN="$APP/Contents/MacOS/TelegramMCPBar"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
cp Info.plist "$APP/Contents/Info.plist"
if [ -n "${VERSION:-}" ]; then
  plutil -replace CFBundleShortVersionString -string "$VERSION" "$APP/Contents/Info.plist"
fi
slices=()
for arch in $ARCHS; do
  swiftc -O -swift-version 5 -parse-as-library \
    -target "$arch-apple-macos14.0" \
    -o "$BIN-$arch" TelegramMCPBar.swift
  slices+=("$BIN-$arch")
done
if [ "${#slices[@]}" -eq 1 ]; then
  mv "${slices[0]}" "$BIN"
else
  lipo -create -output "$BIN" "${slices[@]}"
  rm -f "${slices[@]}"
fi
codesign --force --sign - "$APP" >/dev/null 2>&1
echo "$(cd "$OUT" && pwd)/Telegram MCP.app"
