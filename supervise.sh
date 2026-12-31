#!/bin/sh
# Runs the app inside the container and starts it again when it ends. HUP swaps in the code and settings now on disk.
# To Docker, and so to the proxy that watches Docker, nothing happens.
trap 'kill -TERM "$app"; wait "$app"; exit 0' TERM INT
trap 'swap=1; kill -TERM "$app"' HUP
while :; do
	swap=
	node --disable-warning=ExperimentalWarning --env-file-if-exists=/app/.env src/main.ts &
	app=$!
	# A signal ends the wait early, so wait until the app is really gone.
	while kill -0 "$app" 2>/dev/null; do wait "$app"; done
	[ -n "$swap" ] || sleep 1
done
