# ws-node-app

Minimal Node.js application server with a WebSocket reverse proxy.

- `GET /` and `GET /health` return a small JSON health response.
- WebSocket upgrade requests on `WS_PATH` are proxied to a local backend
  process that the server downloads (pinned release, SHA-256 verified)
  and supervises at startup.

## Environment variables

| Name | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | HTTP listen port |
| `UUID` | _(required)_ | Backend client credential |
| `WS_PATH` | `/ws` | WebSocket upgrade path |
| `BACKEND_PORT` | `10001` | Local backend port |
| `WORK_DIR` | `/tmp/ws-node-app` | Scratch directory for the backend |

## Run

```bash
UUID=<uuid> WS_PATH=/ws-example npm start
```
