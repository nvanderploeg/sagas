# Attachment storage

sagas keeps attachment files on local disk. A client uploads and downloads through short-lived signed
URLs that point back at sagas (`/api/storage/local/<key>`); the signature is their only credential.
`GET /api/storage` tells a signed-in client whether storage is available and the largest file.

## Configuration

| Variable                  | Default       | Meaning                                                                                                     |
| ------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------- |
| `SAGAS_STORAGE_DRIVER`    | `local`       | The only driver. Anything else refuses to boot.                                                             |
| `SAGAS_STORAGE_DIR`       | `/data/files` | Where files live, as `<dir>/<first two characters of the key's ULID>/<key>`. Temp files go in `<dir>/.tmp`. |
| `SAGAS_STORAGE_PREFIX`    | empty         | Prefix of every key: letters, digits, `_` and `-`, with an optional trailing `/`.                           |
| `SAGAS_STORAGE_MAX_BYTES` | `26214400`    | Largest file in bytes (25 MiB).                                                                             |
| `SAGAS_STORAGE_SECRET`    | unset         | At least 32 characters that sign URLs. Unset: a random secret per process.                                  |

Upload URLs last 15 minutes and download URLs 5. With no `SAGAS_STORAGE_SECRET`, a restart
invalidates every URL already handed out; sagas runs one replica, so that is usually fine. Set one to
keep URLs valid across restarts.

If the directory is not writable at boot, sagas still starts: the storage endpoint answers 503 and
`GET /api/storage` reports `available: false`. It checks again every minute.

## Volume

The image declares `VOLUME /data/files`, owned by uid 1000. `deploy/compose.yaml` mounts the named
volume `files` there. Back up that directory with the database: a restore needs both.

## Request body limit

adapter-node refuses a request body over `BODY_SIZE_LIMIT` (default 512K), so a file near the cap needs
a larger limit. The image sets `BODY_SIZE_LIMIT=27262976`, the default cap plus 1 MiB. When you raise
`SAGAS_STORAGE_MAX_BYTES`, raise `BODY_SIZE_LIMIT` in the same change: it must be at least
`SAGAS_STORAGE_MAX_BYTES + 1 MiB`, or sagas refuses to boot. The limit applies to every route, not only
storage. `pnpm dev` does not apply it and skips the check.
