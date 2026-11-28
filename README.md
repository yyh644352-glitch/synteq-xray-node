# synteq-xray-node

Xray VLESS+WS node for the Synteq Apps free tier.

## How it works

- Synteq's gateway terminates TLS and only routes HTTP/HTTPS/WebSocket,
  so Xray runs plain WS (no TLS) behind Caddy.
- Caddy listens on `$PORT` (injected by Synteq):
  - `/` (and any non-WS path) → `200 ok`, satisfying Synteq's health
    probe (must return < 400 within 60 s of instance start).
  - `/ws-e11f5929` → reverse-proxied to Xray on 127.0.0.1:10000.
- Xray: VLESS inbound, UUID `d0ffd919-cd01-46a0-8061-18f03b26a92c`,
  WS path `/ws-e11f5929`.

## Deploy

1. In cloud.synteq.com, create an App from this repo (Dallas region),
   free tier, and install the Synteq GitHub App when prompted.
2. Deploy, wait for the health check to pass, note the assigned
   `*.synteq.app` domain.
3. Client link:

```text
vless://d0ffd919-cd01-46a0-8061-18f03b26a92c@<domain>:443?encryption=none&security=tls&sni=<domain>&type=ws&host=<domain>&path=%2Fws-e11f5929#Synteq-WS
```

Private use only.
