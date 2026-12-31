#!/bin/bash
# Deploys and looks after the jukebox on the machine it runs on. The live copy is a folder of its own, with the
# settings (.env) and the database (data/) that are not in git.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
live="${DEPLOY_DIR:-$HOME/jukebox.mariozechner.at}"

compose() { docker compose --project-directory "$live" -f "$live/docker-compose.yml" "$@"; }
cli() { compose exec -T server node --disable-warning=ExperimentalWarning src/cli.ts "$@"; }

case "${1:-}" in
deploy)
	mkdir -p "$live"
	mkdir -p -m 700 "$live/data"
	[ -f "$live/.env" ] || install -m 600 .env.example "$live/.env"
	rsync -a --delete --exclude .env --exclude data src package.json package-lock.json Dockerfile .dockerignore docker-compose.yml "$live/"
	compose up -d --build
	;;
set-client-id)
	[[ "${2:-}" =~ ^[0-9a-fA-F]{32}$ ]] || { echo "Usage: $0 set-client-id <32 letters and digits>"; exit 1; }
	sed -i "s/^SPOTIFY_CLIENT_ID=.*/SPOTIFY_CLIENT_ID=$2/" "$live/.env"
	compose up -d
	;;
admin-link | devices | revoke) cli "$@" ;;
restart) compose restart ;;
stop) compose stop ;;
logs) compose logs -f --tail 100 ;;
*)
	echo "Usage: $0 deploy | set-client-id <id> | admin-link | devices | revoke <number | all> | restart | stop | logs"
	exit 1
	;;
esac
