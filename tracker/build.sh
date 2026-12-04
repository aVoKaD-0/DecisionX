#!/bin/sh
set -eu

tracker_path=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
build_path="$tracker_path/.build"
mkdir -p "$build_path"

swiftc -module-cache-path "$build_path/module-cache" -O \
    "$tracker_path"/Sources/*.swift -o "$build_path/tracker"
