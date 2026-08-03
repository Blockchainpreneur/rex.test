#!/bin/bash
# Keeps the devnet API quick-tunnel alive and publishes its URL to the REX
# beacon gist. The web app resolves the API URL from the beacon at runtime,
# so a tunnel death self-heals in <60s with no redeploy.
GIST=4c4c3bd72135e51918429ba0e41eb715
STATE=/tmp/rex-tunnel-url
WLOG=/tmp/tunnel-watchdog.log
GH=~/.local/bin/gh
# health-check via public DNS — the local ISP resolver drops fresh
# trycloudflare subdomains (root cause of false "tunnel down")
check() {
  local url="$1" host ip
  host="${url#https://}"
  ip=$(dig +short "$host" @1.1.1.1 | head -1)
  [ -z "$ip" ] && ip=$(dig +short "$host" @8.8.8.8 | head -1)
  [ -z "$ip" ] && return 1
  curl -s -m 10 -o /dev/null -f --resolve "$host:443:$ip" "$url/strategies"
}
while true; do
  URL=$(cat "$STATE" 2>/dev/null)
  ok=false
  [ -n "$URL" ] && check "$URL" && ok=true
  if [ "$ok" != true ]; then
    echo "$(date) tunnel down (was: ${URL:-none}) — relaunching" >> "$WLOG"
    pkill -f 'cloudflared tunnel' 2>/dev/null
    sleep 2
    LOG=/tmp/cf-tunnel-live.log
    : > "$LOG"
    (cloudflared tunnel --no-autoupdate --url http://localhost:4100 >> "$LOG" 2>&1 &)
    URL=""
    for _ in $(seq 1 20); do
      sleep 2
      URL=$(grep -o 'https://[a-z-]*\.trycloudflare\.com' "$LOG" | tail -1)
      [ -n "$URL" ] && break
    done
    # quick tunnels take ~10-20s to route after printing the URL — retry
    healthy=false
    if [ -n "$URL" ]; then
      for _ in $(seq 1 8); do
        check "$URL" && healthy=true && break
        sleep 5
      done
    fi
    if [ "$healthy" = true ]; then
      echo "$URL" > "$STATE"
      JSON=$(printf '{"api":"%s","ws":"wss://%s"}' "$URL" "${URL#https://}")
      "$GH" api "gists/$GIST" -X PATCH -f "files[rex-beacon.json][content]=$JSON" > /dev/null 2>&1 \
        && echo "$(date) beacon → $URL" >> "$WLOG" \
        || echo "$(date) GIST UPDATE FAILED for $URL" >> "$WLOG"
    else
      echo "$(date) relaunch failed; retrying next cycle" >> "$WLOG"
    fi
  fi
  sleep 30
done
