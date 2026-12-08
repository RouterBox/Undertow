#!/bin/bash
# Undertow startup — starts Neo4j + Undertow service

# Resolve script-relative paths so this works from any cwd
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="$SCRIPT_DIR/service/.env"

if [ ! -f "$ENV_FILE" ]; then
  echo "ERROR: $ENV_FILE not found."
  echo "Copy service/.env.example to service/.env and configure it first."
  exit 1
fi
set -a; source "$ENV_FILE"; set +a

if [ -z "$NEO4J_PASS" ]; then
  echo "ERROR: NEO4J_PASS not set in $ENV_FILE"
  exit 1
fi
NEO4J_USER="${NEO4J_USER:-neo4j}"

echo "Starting Undertow..."

# Start Neo4j if not running
# The name filter matches substrings, so match the whole line: another container
# whose name merely contains "neo4j" must not count as ours being up.
#
# This script manages one container, named exactly "neo4j". The 127.0.0.1 port
# binding below applies only to a container this script creates: an existing
# one keeps the binding it was created with.
if docker container inspect neo4j > /dev/null 2>&1; then
  # Host addresses of the published ports, "|"-separated. Empty, 0.0.0.0 or ::
  # means every interface. Read from the container's settings, so it works
  # whether or not the container is running.
  BINDINGS=$(docker container inspect --format '{{range $port, $binds := .HostConfig.PortBindings}}{{range $binds}}{{.HostIp}}|{{end}}{{end}}' neo4j 2>/dev/null)
  if printf '|%s' "$BINDINGS" | grep -Eq '\|(0\.0\.0\.0|::)?\|'; then
    echo ""
    echo "WARNING: the existing \"neo4j\" container publishes Neo4j on ALL network interfaces,"
    echo "  so the database is reachable from other machines. This script does not change an"
    echo "  existing container. To publish on this machine only: back up the data first"
    echo "  (backupAndRestoreDataGuide.md), then run"
    echo "    docker stop neo4j && docker rm neo4j"
    echo "  and start this script again. The data stays in the neo4j_data volume."
    echo ""
  fi
  NEO4J_OTHER=""
else
  # No container of ours. One under another name that already publishes the
  # bolt port would make a new one fail on that port.
  NEO4J_OTHER=$(docker ps --filter publish=7687 --format '{{.Names}}' | head -1)
fi

if [ -n "$NEO4J_OTHER" ]; then
  echo ""
  echo "WARNING: no container named \"neo4j\", but \"$NEO4J_OTHER\" already publishes port 7687."
  echo "  This script only starts and creates a container named exactly \"neo4j\", so it leaves"
  echo "  Neo4j alone and goes on. If \"$NEO4J_OTHER\" is your Neo4j, rename it to let this"
  echo "  script manage it:  docker rename $NEO4J_OTHER neo4j"
  echo ""
elif ! docker ps --filter name=neo4j --format '{{.Names}}' | grep -qx neo4j; then
  echo "Starting Neo4j..."
  # NEO4J_AUTH is composed at runtime and scoped to the docker run only.
  docker start neo4j 2>/dev/null || NEO4J_AUTH="$(printf '%s/%s' "$NEO4J_USER" "$NEO4J_PASS")" docker run -d --name neo4j \
    -p 127.0.0.1:7474:7474 -p 127.0.0.1:7687:7687 \
    -e NEO4J_AUTH \
    -e NEO4J_PLUGINS='["apoc", "graph-data-science"]' \
    -v neo4j_data:/data \
    neo4j:community
else
  echo "Neo4j already running."
fi

# Wait for Neo4j to be ready
echo "Waiting for Neo4j..."
until curl -s http://localhost:7474 > /dev/null 2>&1; do sleep 1; done
echo "Neo4j ready."

# Kill existing Undertow service if running
if curl -s http://localhost:3030/health > /dev/null 2>&1; then
  echo "Stopping existing Undertow service..."
  case "$(uname -s)" in
    MINGW*|MSYS*|CYGWIN*)
      # Windows (Git Bash and the like)
      PID=$(netstat -ano 2>/dev/null | grep ':3030.*LISTENING' | awk '{print $5}' | head -1)
      [ -n "$PID" ] && taskkill //PID "$PID" //F > /dev/null 2>&1
      ;;
    *)
      # Linux and macOS: the process listening on TCP 3030. lsof is on macOS
      # and most Linux systems; ss (iproute2) covers a Linux without it.
      PID=""
      if command -v lsof > /dev/null 2>&1; then
        PID=$(lsof -nP -iTCP:3030 -sTCP:LISTEN -t 2>/dev/null | head -1)
      fi
      if [ -z "$PID" ] && command -v ss > /dev/null 2>&1; then
        PID=$(ss -ltnpH 'sport = :3030' 2>/dev/null | sed -n 's/.*pid=\([0-9][0-9]*\).*/\1/p' | head -1)
      fi
      if [ -n "$PID" ]; then
        # Only ever stop Undertow: the listener must be a process started from
        # service/server.js. Anything else on the port is left alone.
        PID_ARGS=$(ps -o args= -p "$PID" 2>/dev/null)
        case "$PID_ARGS" in
          *server.js*) ;;
          *)
            echo "ERROR: port 3030 is held by process $PID, which does not look like the Undertow service:"
            echo "  ${PID_ARGS:-(command line not readable)}"
            echo "  It was NOT stopped. Stop it yourself, or free the port, then run this script again."
            exit 1
            ;;
        esac
        kill "$PID" 2>/dev/null
        # Give it a few seconds to exit, then force it.
        for _ in 1 2 3 4 5; do
          kill -0 "$PID" 2>/dev/null || break
          sleep 1
        done
        kill -0 "$PID" 2>/dev/null && kill -9 "$PID" 2>/dev/null
      else
        echo "  Could not find the process listening on port 3030 (needs lsof or ss, and permission to see it)."
        echo "  Stop it yourself, or the new service will fail to bind the port."
      fi
      ;;
  esac
  sleep 1
fi

# Start Undertow service (dotenv loads .env automatically)
echo "Starting Undertow service..."
node "$SCRIPT_DIR/service/server.js" &
UNDERTOW_PID=$!

sleep 2
if curl -s http://localhost:3030/health > /dev/null 2>&1; then
  echo ""
  echo "=== Undertow online ==="
  echo "  Neo4j Browser: http://localhost:7474"
  echo "  Undertow API:   http://localhost:3030"
  echo "  Health check:  http://localhost:3030/health"
  echo "  PID: $UNDERTOW_PID"
  echo ""
else
  echo "Undertow failed to start. Check logs."
fi

wait $UNDERTOW_PID
