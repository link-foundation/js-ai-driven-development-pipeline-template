#!/usr/bin/env bash
set -eu
case "$RUNNER_OS/$RUNNER_ARCH" in
  Linux/X64) archive=linux-unpacked/resources/app.asar ;;
  Windows/X64) archive=win-unpacked/resources/app.asar ;;
  macOS/ARM64) archive='mac-arm64/Universal Example App.app/Contents/Resources/app.asar' ;;
  macOS/X64) archive='mac/Universal Example App.app/Contents/Resources/app.asar' ;;
  *) exit 1 ;;
esac
test -f "examples/universal-app/out/$archive" && test -s "examples/universal-app/out/$archive"
