#!/usr/bin/env bash
set -euo pipefail

# Keyleaf macOS Universal2 Developer ID Signing & Notarization Script
#
# Required environment variables (never hardcode credentials):
#   APPLE_SIGNING_IDENTITY          e.g. "Developer ID Application: Keyleaf Labs (TEAMID)"
#   APP_BUNDLE_PATH                 Path to built Universal2 Keyleaf.app
#   OUTPUT_DMG_PATH                 Destination .dmg path (e.g. dist/Keyleaf_1.5.0_universal.dmg)
#
# Notarization authentication (provide EITHER keychain profile OR Apple ID credentials):
#   APPLE_NOTARY_KEYCHAIN_PROFILE   xcrun notarytool keychain profile name
#   OR:
#   APPLE_ID, APPLE_TEAM_ID, APPLE_APP_SPECIFIC_PASSWORD

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DESKTOP_APP_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
ENTITLEMENTS_PATH="$DESKTOP_APP_DIR/src-tauri/Entitlements.plist"

: "${APPLE_SIGNING_IDENTITY:?APPLE_SIGNING_IDENTITY must be set}"
: "${APP_BUNDLE_PATH:?APP_BUNDLE_PATH must be set}"
: "${OUTPUT_DMG_PATH:?OUTPUT_DMG_PATH must be set}"

if [ ! -d "$APP_BUNDLE_PATH" ]; then
  echo "ERROR: APP_BUNDLE_PATH does not exist: $APP_BUNDLE_PATH" >&2
  exit 1
fi

if [ ! -f "$ENTITLEMENTS_PATH" ]; then
  echo "ERROR: Entitlements.plist missing at $ENTITLEMENTS_PATH" >&2
  exit 1
fi

if grep -q "com.apple.security.app-sandbox" "$ENTITLEMENTS_PATH"; then
  echo "ERROR: Entitlements.plist must not enable App Sandbox for macOS v1 Developer ID." >&2
  exit 1
fi

echo "1. Verifying Rust desktop-shell builds with direct-updater feature enabled..."
cargo test --manifest-path "$DESKTOP_APP_DIR/Cargo.toml" -p desktop-shell --features direct-updater

echo "2. Signing Universal2 app bundle inside-out with Hardened Runtime..."
if [ -d "$APP_BUNDLE_PATH/Contents/Frameworks" ]; then
  while IFS= read -r -d '' embedded; do
    codesign \
      --force \
      --options runtime \
      --timestamp \
      --sign "$APPLE_SIGNING_IDENTITY" \
      "$embedded"
  done < <(find "$APP_BUNDLE_PATH/Contents/Frameworks" -maxdepth 2 \( -name "*.dylib" -o -name "*.framework" \) -print0)
fi

codesign \
  --force \
  --options runtime \
  --timestamp \
  --entitlements "$ENTITLEMENTS_PATH" \
  --sign "$APPLE_SIGNING_IDENTITY" \
  "$APP_BUNDLE_PATH"

codesign --verify --deep --strict --verbose=2 "$APP_BUNDLE_PATH"

echo "3. Creating signed DMG at $OUTPUT_DMG_PATH..."
mkdir -p "$(dirname "$OUTPUT_DMG_PATH")"
rm -f "$OUTPUT_DMG_PATH"
STAGING_DIR="$(mktemp -d)"
trap 'rm -rf "$STAGING_DIR"' EXIT

cp -R "$APP_BUNDLE_PATH" "$STAGING_DIR/Keyleaf.app"
ln -s /Applications "$STAGING_DIR/Applications"

hdiutil create \
  -volname "Keyleaf" \
  -srcfolder "$STAGING_DIR" \
  -ov \
  -format UDZO \
  "$OUTPUT_DMG_PATH"

codesign \
  --force \
  --timestamp \
  --sign "$APPLE_SIGNING_IDENTITY" \
  "$OUTPUT_DMG_PATH"

echo "4. Submitting DMG to Apple Notary Service..."
if [ -n "${APPLE_NOTARY_KEYCHAIN_PROFILE:-}" ]; then
  xcrun notarytool submit "$OUTPUT_DMG_PATH" \
    --keychain-profile "$APPLE_NOTARY_KEYCHAIN_PROFILE" \
    --wait
else
  : "${APPLE_ID:?APPLE_ID must be set when APPLE_NOTARY_KEYCHAIN_PROFILE is unset}"
  : "${APPLE_TEAM_ID:?APPLE_TEAM_ID must be set when APPLE_NOTARY_KEYCHAIN_PROFILE is unset}"
  : "${APPLE_APP_SPECIFIC_PASSWORD:?APPLE_APP_SPECIFIC_PASSWORD must be set when APPLE_NOTARY_KEYCHAIN_PROFILE is unset}"

  xcrun notarytool submit "$OUTPUT_DMG_PATH" \
    --apple-id "$APPLE_ID" \
    --team-id "$APPLE_TEAM_ID" \
    --password "$APPLE_APP_SPECIFIC_PASSWORD" \
    --wait
fi

echo "5. Stapling notarization ticket and verifying Gatekeeper..."
xcrun stapler staple "$OUTPUT_DMG_PATH"
xcrun stapler validate "$OUTPUT_DMG_PATH"
spctl --assess --type open --context context:primary-signature --verbose=2 "$OUTPUT_DMG_PATH"

echo "6. Release SHA-256 digest (update desktop-app/packaging/macos/keyleaf.rb):"
shasum -a 256 "$OUTPUT_DMG_PATH"
