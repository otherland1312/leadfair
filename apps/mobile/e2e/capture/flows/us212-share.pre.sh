#!/usr/bin/env bash
# Put exactly one phone-sized card photo into MediaStore (Google Photos shows it first). The flow signs in,
# leaves LeadFair in the background for 35 s and shares the photo from Google Photos.
set -euo pipefail
HERE=$(cd "$(dirname "$0")/../../../modules/card-capture" && pwd)
adb shell rm -f /sdcard/Pictures/leadfair-share.jpg
adb shell content delete --uri content://media/external/images/media --where "_display_name='leadfair-share.jpg'" >/dev/null 2>&1 || true
adb push "$HERE/fixtures/rot/share-photo.jpg" /sdcard/Pictures/leadfair-share.jpg >/dev/null
adb shell am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file:///sdcard/Pictures/leadfair-share.jpg >/dev/null
