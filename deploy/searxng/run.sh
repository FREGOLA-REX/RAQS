#!/bin/zsh
# run.sh: start (or restart) the local SearXNG RAQS's web search reads (platform design §67), on 127.0.0.1:8888.
# Needs a Docker engine (colima start, or Docker Desktop). Its settings live in ~/.raqs/searxng, copied from here once,
# with a secret of its own. Stop it with: docker rm -f raqs-searxng
set -e
HERE=${0:A:h}
CONFIG=$HOME/.raqs/searxng
PORT=${RAQS_SEARXNG_PORT:-8888}
mkdir -p $CONFIG
if [ ! -f $CONFIG/settings.yml ]; then
  sed "s/RAQS_LOCAL_SECRET/$(openssl rand -hex 32)/" $HERE/settings.yml > $CONFIG/settings.yml
fi
docker rm -f raqs-searxng > /dev/null 2>&1 || true
docker run -d --name raqs-searxng --restart unless-stopped -p 127.0.0.1:$PORT:8080 -v $CONFIG:/etc/searxng searxng/searxng@sha256:7c7cbe509429e82755104b2a95f52085a98633c95d53f44e4e905fa3a59f08c8 > /dev/null
for tries in {1..60}; do
  curl -sf "http://127.0.0.1:$PORT/search?q=test&format=json" > /dev/null && { echo "SearXNG ready on 127.0.0.1:$PORT"; exit 0 }
  sleep 2
done
echo "SearXNG did not answer on 127.0.0.1:$PORT; docker logs raqs-searxng"
exit 1
