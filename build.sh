#!/bin/bash
set -euo pipefail
if [[ "$(uname -s)" != Darwin ]]; then
    echo "Build this app on macOS." >&2
    exit 1
fi
app="${1:-}"
if [[ -n "$app" && "$app" != /* ]]; then
    app="$PWD/$app"
fi
cd "$(dirname "$0")"
app="${app:-$PWD/dist/Mac 扩展屏.app}"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources/web" build/modules
export CLANG_MODULE_CACHE_PATH="$PWD/build/modules"
xcrun clang -fobjc-arc -mmacosx-version-min=14.0 -c VirtualDisplay.m -o build/VirtualDisplay.o
xcrun swiftc -target "$(arch)-apple-macos14.0" -swift-version 5 -module-cache-path "$CLANG_MODULE_CACHE_PATH" \
    -O -import-objc-header VirtualDisplay.h main.swift build/VirtualDisplay.o \
    -o "$app/Contents/MacOS/MacExtension"
cp Info.plist "$app/Contents/Info.plist"
cp server.mjs "$app/Contents/Resources/"
cp web/owner.html web/owner.js web/receiver.html web/receiver.js web/ui.css "$app/Contents/Resources/web/"
for notice in LICENSE THIRD_PARTY_NOTICES.md CHROMIUM-LICENSE; do
    if [[ -f "$notice" ]]; then
        cp "$notice" "$app/Contents/Resources/"
    fi
done
/usr/bin/codesign --force --sign - "$app"
/usr/bin/codesign --verify --strict "$app"
