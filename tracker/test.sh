#!/bin/sh
set -eu

tracker_path=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
build_path="$tracker_path/.build"
"$tracker_path/build.sh"

swiftc -module-cache-path "$build_path/module-cache" \
    "$tracker_path/Sources/Capture.swift" "$tracker_path/Sources/Store.swift" \
    "$tracker_path/Tests/TrackerTests.swift" -o "$build_path/tracker-tests"
"$build_path/tracker-tests"

ZAKLADKA_TRACKER_DIR=$(mktemp -d)
export ZAKLADKA_TRACKER_DIR
runner=
cleanup() {
    if [ -n "$runner" ]; then
        kill "$runner" 2>/dev/null || true
        wait "$runner" 2>/dev/null || true
    fi
    rm -rf -- "$ZAKLADKA_TRACKER_DIR"
}
trap cleanup EXIT
tracker="$build_path/tracker"

"$tracker" status | /usr/bin/grep -q '"paused":false'
"$tracker" pause
"$tracker" status | /usr/bin/grep -q '"paused":true'
if "$tracker" snapshot >/dev/null 2>&1; then
    echo "Snapshot must refuse to capture while paused." >&2
    exit 1
fi
"$tracker" resume
"$tracker" status | /usr/bin/grep -q '"paused":false'

cat > "$ZAKLADKA_TRACKER_DIR/policy.json" <<'JSON'
{"allowed_browser_domains":[],"blocked_browser_domains":[],"blocked_bundle_ids":["com.google.Chrome","com.microsoft.VSCode","com.microsoft.VSCodeInsiders","com.jetbrains.pycharm","com.jetbrains.pycharm.ce","ru.keepcoder.Telegram","org.telegram.desktop"]}
JSON
"$tracker" snapshot | /usr/bin/grep -q '"items":\[\]'
"$tracker" pause
"$tracker" run 2>"$ZAKLADKA_TRACKER_DIR/runner.log" &
runner=$!
for attempt in 1 2 3 4 5 6 7 8 9 10; do
    /usr/bin/grep -q 'sampling' "$ZAKLADKA_TRACKER_DIR/runner.log" && break
    sleep 0.1
done
/usr/bin/grep -q 'sampling' "$ZAKLADKA_TRACKER_DIR/runner.log"
if "$tracker" run 2>"$ZAKLADKA_TRACKER_DIR/duplicate.log"; then
    echo "Expected the second tracker to be rejected." >&2
    exit 1
fi
/usr/bin/grep -q 'Another tracker' "$ZAKLADKA_TRACKER_DIR/duplicate.log"
echo "Tracker command checks passed."
