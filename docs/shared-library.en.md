# Shared library

Run the shared-library service on an ordinary computer, a cloud server, a home server or a NAS. For use on a single computer, the desktop app's default local library needs no separate service.

## Ordinary computer

Requires Node.js 24.22.0 or newer 24.x. From the project directory:

```sh
npm ci --cache ./tmp/npm-cache
npm run build
npm run server
```

The default port is `5368`. The service prints a pairing code.

- Desktop app on the same computer: connect to `http://127.0.0.1:5368`.
- Another computer: connect using the service computer's LAN address, such as `http://192.168.1.100:5368`.
- Enter the same pairing code on both devices. An already connected desktop app can also display the code in Settings.

Keep the service computer running. Devices must be able to reach it, and the computer must allow access to port `5368`. For access across networks, use an already connected private network.

## Moving a local library

The desktop app's local data is stored in the system's Shizang application-data directory. The standalone service stores data in the project's `data/` directory by default. These are separate libraries.

On desktop, connect once and then switch between local and remote libraries in Settings. The remote address and credentials are kept encrypted, and your selection survives restarts. Use the change-remote-library action to connect to another address.

Switching does not move data or start an X sync. The local library remains available when the remote service is offline, and local-mode startup does not contact that service.

Export a JSON backup from the local library, switch to the shared library, then import that backup. Both computers should then connect to the shared service. Switching the connection does not move existing data automatically.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `SHIZANG_DATA_DIR` | `data` | Persistent data directory |
| `SHIZANG_NAME` | `拾藏 · 共享资料库` | Display name |
| `HOST` | `0.0.0.0` | Listen address |
| `PORT` | `5368` | Service port |

## Docker and NAS

From the source tree:

```sh
npm run build
npm run setup:shared
docker compose up -d --build
```

Run `npm run setup:shared` before starting Compose. It creates `.env` using the data directory's owner and preserves existing settings. Compose requires `SHIZANG_UID` and `SHIZANG_GID`; `SHIZANG_PORT`, `SHIZANG_BIND` and `SHIZANG_DATA_PATH` configure the host port, address and data path. On a Docker GUI without Node.js, copy `.env.example` to `.env` and fill in the data directory owner's UID/GID. The program mounts `./dist` read-only and persists data in the configured data directory.

For an ARM64 offline bundle:

```sh
docker load -i x-like-<version>-arm64.tar
docker compose -f compose.offline.yaml up -d
```

On a NAS with a Docker GUI, import the image, create a project in the extracted bundle directory and use its `docker-compose.yaml`. An offline deployment does not need to pull the image again.

Use the bundle's `.env.example`, which contains the image version. Set the data directory owner's UID/GID, save it as `.env` and make sure the GUI loads it before starting the project. Current desktop releases target Mac and Windows; mobile releases are deferred.

Check `http://<service-address>:5368/api/health`; a response containing `ok: true` means the service is running. The pairing code is stored in `data/pairing-key`.

## Saved videos

Manually saved videos are stored in the data directory's separate `videos` folder, or `data/videos` with the standalone service's default configuration. It contains only `.mp4` and `.webm` files named with author, post and media identifiers. Internal records stay in `media/.video-index`.

On startup, the library moves previously saved videos into this folder while preserving image caches and in-app playback. Conflicting files remain in their original location and can still be played. For a local desktop library, choose Library → Open local data directory, then open `videos`. A remote library stores these files on its server.

## Updates and backups

For a server-program update, stop the service, replace `dist`, then start it using the same data directory. Static interface updates load after a refresh or reopening the app.

To back up everything, stop the service, copy the complete data directory and start it again. Restore that directory while the service is stopped and ensure the service user can write to it. JSON exports preserve content and organization; the full data directory also preserves saved media and device connections.

Before a schema upgrade, the service creates and validates a SQLite snapshot under `data/backups`. A failed backup prevents the upgrade, and a failed migration rolls back. To restore, stop the corresponding service, run `npm run restore:library -- --data-dir ./data --list`, then `npm run restore:library -- --data-dir ./data --backup "<backup-file>"`. Restore retains the previous database and WAL files under `backups/before-restore-*` and leaves media files in place.

Desktop startup failures offer logs, retry and recovery. A running desktop app also has a Library menu to restart into recovery. The standalone service prints startup errors and writes redacted diagnostics to `data/logs/startup.log`.
