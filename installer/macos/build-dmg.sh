#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
ARCH=${1:?amd64 or arm64 required}
case "$ARCH" in amd64) LABEL=x64;; arm64) LABEL=arm64;; *) exit 2;; esac
VERSION=${VERSION:-0.1.0}
APP="$ROOT/dist/mistral.app"
rm -rf "$ROOT/dist/dmg-root"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources" "$ROOT/dist/dmg-root"
cp "$ROOT/dist/mistral" "$APP/Contents/MacOS/mistral"
cp "$ROOT/internal/branding/assets/app.icns" "$APP/Contents/Resources/app.icns"
for language in en zh_CN; do
  mkdir -p "$APP/Contents/Resources/$language.lproj"
  printf '"CFBundleDisplayName" = "mistral";\n"CFBundleName" = "mistral";\n' > "$APP/Contents/Resources/$language.lproj/InfoPlist.strings"
done
chmod +x "$APP/Contents/MacOS/mistral" "$ROOT/dist/mistral-updater"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleName</key><string>mistral</string>
<key>CFBundleDisplayName</key><string>mistral</string>
<key>CFBundleIconFile</key><string>app</string>
<key>LSHasLocalizedDisplayName</key><true/>
<key>CFBundleIdentifier</key><string>com.shusfun.mistral</string>
<key>CFBundleShortVersionString</key><string>$VERSION</string>
<key>CFBundleVersion</key><string>$VERSION</string>
<key>CFBundleExecutable</key><string>mistral</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>LSMinimumSystemVersion</key><string>12.0</string>
<key>NSHighResolutionCapable</key><true/>
<key>CFBundleLocalizations</key><array><string>en</string><string>zh_CN</string></array>
</dict></plist>
PLIST
if [ -n "${MAC_SIGN_IDENTITY:-}" ]; then
  codesign --force --options runtime --timestamp --sign "$MAC_SIGN_IDENTITY" "$APP"
  codesign --force --options runtime --timestamp --sign "$MAC_SIGN_IDENTITY" "$ROOT/dist/mistral-updater"
  ditto -c -k --keepParent "$APP" "$ROOT/dist/notarize.zip"
  xcrun notarytool submit "$ROOT/dist/notarize.zip" --apple-id "$APPLE_ID" --password "$APPLE_APP_PASSWORD" --team-id "$APPLE_TEAM_ID" --wait
  xcrun stapler staple "$APP"
else
  codesign --force --sign - "$APP"
fi
ditto "$APP" "$ROOT/dist/dmg-root/mistral.app"
ln -s /Applications "$ROOT/dist/dmg-root/Applications"
DMG="$ROOT/dist/mistral-macos-$LABEL.dmg"
hdiutil create -volname "mistral" -srcfolder "$ROOT/dist/dmg-root" -ov -format UDZO "$DMG"
if [ -n "${MAC_SIGN_IDENTITY:-}" ]; then
  codesign --force --timestamp --sign "$MAC_SIGN_IDENTITY" "$DMG"
  xcrun notarytool submit "$DMG" --apple-id "$APPLE_ID" --password "$APPLE_APP_PASSWORD" --team-id "$APPLE_TEAM_ID" --wait
  xcrun stapler staple "$DMG"
fi
