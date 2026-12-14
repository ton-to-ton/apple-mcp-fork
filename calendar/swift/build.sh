#!/usr/bin/env bash
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  printf '%s\n' 'The Calendar helper app must be built on macOS with Xcode Command Line Tools.' >&2
  exit 1
fi

calendar_package_root="$(cd "$(dirname "$0")/.." && pwd)"
calendar_build_dir="$calendar_package_root/build"
calendar_app_path="$calendar_build_dir/AppleMCPCalendarHelper.app"
calendar_signing_identity="${CODESIGN_IDENTITY:--}"
calendar_sdk_path="$(xcrun --sdk macosx --show-sdk-path)"
calendar_version="$(node -p 'require(process.argv[1]).version' "$calendar_package_root/package.json")"

mkdir -p "$calendar_build_dir"
calendar_stage_dir="$(mktemp -d "$calendar_build_dir/.calendar-native-build.XXXXXX")"
trap 'rm -rf "$calendar_stage_dir"' EXIT
calendar_staged_app="$calendar_stage_dir/AppleMCPCalendarHelper.app"
mkdir -p "$calendar_staged_app/Contents/MacOS"
cp "$calendar_package_root/swift/Info.plist" "$calendar_staged_app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString $calendar_version" "$calendar_staged_app/Contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $calendar_version" "$calendar_staged_app/Contents/Info.plist"
/usr/bin/plutil -lint "$calendar_staged_app/Contents/Info.plist"

for calendar_arch in arm64 x86_64; do
  xcrun --sdk macosx swiftc \
    -O -swift-version 5 \
    -sdk "$calendar_sdk_path" \
    -target "$calendar_arch-apple-macosx14.0" \
    "$calendar_package_root/swift/CalendarHelper.swift" \
    -framework EventKit -framework Foundation -framework AppKit \
    -o "$calendar_stage_dir/calendar-helper-$calendar_arch"
done

xcrun lipo -create \
  "$calendar_stage_dir/calendar-helper-arm64" \
  "$calendar_stage_dir/calendar-helper-x86_64" \
  -output "$calendar_staged_app/Contents/MacOS/calendar-helper"
chmod 755 "$calendar_staged_app/Contents/MacOS/calendar-helper"

# A real Developer ID keeps the designated requirement stable across releases.
# Ad-hoc signing works for a local build, but changes to that build may cause
# macOS to ask for Calendar permission again. No existing TCC grants are edited.
if [[ "$calendar_signing_identity" == "-" ]]; then
  /usr/bin/codesign --force --sign - "$calendar_staged_app"
else
  /usr/bin/codesign --force --sign "$calendar_signing_identity" \
    --options runtime --timestamp "$calendar_staged_app"
fi
/usr/bin/codesign --verify --strict --verbose=2 "$calendar_staged_app"

# Do not replace an existing working bundle until compilation and signing pass.
if [[ -e "$calendar_app_path" ]]; then
  mv "$calendar_app_path" "$calendar_stage_dir/previous.app"
fi
if ! mv "$calendar_staged_app" "$calendar_app_path"; then
  if [[ -e "$calendar_stage_dir/previous.app" ]]; then
    mv "$calendar_stage_dir/previous.app" "$calendar_app_path"
  fi
  exit 1
fi
printf '%s\n' "Built Calendar helper: $calendar_app_path"
