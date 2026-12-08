#!/usr/bin/env bash
set -uo pipefail
OUT_DIR="${1:?missing output dir}"
mkdir -p "$OUT_DIR"
adb logcat -c || true
(cd ci-isolated/mobile-android && gradle --no-daemon connectedDebugAndroidTest) > "$OUT_DIR/instrumented.log" 2>&1
TEST_EXIT=$?
cat "$OUT_DIR/instrumented.log"
adb pull /sdcard/Android/data/io.github.chatter.shell/cache/screenshots "$OUT_DIR/screenshots" || true
adb exec-out screencap -p > "$OUT_DIR/final.png" || true
adb logcat -d -v time > "$OUT_DIR/logcat.txt" || true
exit "$TEST_EXIT"
