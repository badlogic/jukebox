#!/bin/bash
# Deploys and looks after the jukebox on the machine it runs on. The live copy is a folder of its own, with the
# settings (.env) and the database (data/) that are not in git.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
live="${DEPLOY_DIR:-$HOME/jukebox.mariozechner.at}"

compose() { docker compose --project-directory "$live" -f "$live/docker-compose.yml" "$@"; }
cli() { compose exec -T server node --disable-warning=ExperimentalWarning src/cli.ts "$@"; }
# What the container is made of. While this stays the same, an update only swaps the app inside it.
container=(Dockerfile .dockerignore supervise.sh docker-compose.yml package.json package-lock.json)

# 403 is the "Scan the QR code to join" page: the app is up.
healthy() {
	for _ in $(seq 40); do
		compose exec -T server node -e 'fetch("http://127.0.0.1:3000/").then((r) => process.exit(r.status === 403 ? 0 : 1), () => process.exit(1))' 2>/dev/null && return
		sleep 0.25
	done
	return 1
}
swap() { compose exec -T server sh -c 'kill -HUP 1' && sleep 0.5 && healthy; }

case "${1:-}" in
deploy)
	for file in "${container[@]}"; do
		cmp -s "$file" "$live/$file" && continue
		echo "$file changed, which needs a new container. That makes the shared proxy reload and stops the app for"
		echo "a few seconds. When that is fine: $0 deploy-container"
		exit 1
	done
	rm -rf "$live/previous" && cp -a "$live/src" "$live/previous"
	rsync -a --delete src "$live/"
	if ! swap; then
		echo "The new version doesn't start. Going back to the one before."
		rsync -a --delete "$live/previous/" "$live/src/"
		swap
		exit 1
	fi
	echo "Updated."
	;;
deploy-container)
	mkdir -p "$live"
	mkdir -p -m 700 "$live/data"
	[ -f "$live/.env" ] || install -m 600 .env.example "$live/.env"
	rsync -a --delete src "${container[@]}" "$live/"
	compose build
	compose up -d
	healthy
	echo "Updated, with a new container."
	;;
set-client-id)
	[[ "${2:-}" =~ ^[0-9a-fA-F]{32}$ ]] || { echo "Usage: $0 set-client-id <32 letters and digits>"; exit 1; }
	sed -i "s/^SPOTIFY_CLIENT_ID=.*/SPOTIFY_CLIENT_ID=$2/" "$live/.env"
	swap
	;;
admin-link | devices | revoke) cli "$@" ;;
restart) swap ;;
logs) compose logs -f --tail 100 ;;
*)
	echo "Usage: $0 deploy | deploy-container | set-client-id <id> | admin-link | devices | revoke <number | links | all> | restart | logs"
	exit 1
	;;
esac
