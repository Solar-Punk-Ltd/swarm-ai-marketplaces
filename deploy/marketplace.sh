#!/usr/bin/env bash
# Deploys a marketplace from marketplace.config.json (repo root):
#   1. contracts  — SplitterFactory via Deploy.s.sol (writes splitterFactory + deploy block back into
#                   the config); on re-runs the existing factory is kept and SyncTerms.s.sol applies
#                   any changed treasury / taxBps / onboardingFee
#   2. service    — marketplace-service in Docker Compose (deploy/docker-compose.yml)
#   3. ui         — marketplace-ui built for this factory and uploaded to a Swarm feed
#
# Per-instance settings and keys: deploy/marketplace.env (copy deploy/marketplace.env.example).
#
# Usage: deploy/marketplace.sh [--redeploy] [--skip-contracts] [--skip-service] [--skip-ui] [--down]
#   --redeploy   deploy a new factory even if the config already names one
#   --down       stop this marketplace's service container and exit
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO"
CONFIG=marketplace.config.json
ENV_FILE=deploy/marketplace.env
COMPOSE_FILE=deploy/docker-compose.yml
FOUNDRY_IMAGE=ghcr.io/foundry-rs/foundry:stable

REDEPLOY=0 SKIP_CONTRACTS=0 SKIP_SERVICE=0 SKIP_UI=0 DOWN=0
for arg in "$@"; do
  case "$arg" in
    --redeploy) REDEPLOY=1 ;;
    --skip-contracts) SKIP_CONTRACTS=1 ;;
    --skip-service) SKIP_SERVICE=1 ;;
    --skip-ui) SKIP_UI=1 ;;
    --down) DOWN=1 ;;
    -h | --help) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; exit 2 ;;
  esac
done

step() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33mWARN:\033[0m %s\n' "$*" >&2; }
die() { printf '\033[1;31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "$1 is required"; }

# Reads a dotted path from the config (empty when missing). No jq on Git Bash, so node.
cfg() {
  node -e '
    const c = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const v = process.argv[2].split(".").reduce((o, k) => (o == null ? undefined : o[k]), c);
    process.stdout.write(v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));
  ' "$CONFIG" "$1"
}

# ── Preflight ────────────────────────────────────────────────────────────────
need node
need curl
if [[ ! -f "$CONFIG" ]]; then
  cp marketplace.config.example.json "$CONFIG"
  die "Created $CONFIG from the example. Edit treasury, taxBps, acceptedAssets etc., then re-run."
fi
if [[ ! -f "$ENV_FILE" ]]; then
  cp deploy/marketplace.env.example "$ENV_FILE"
  die "Created $ENV_FILE from the example. Fill in PRIVATE_KEY, RPC_URL, POSTAGE_BATCH_ID etc., then re-run."
fi
set -a
# shellcheck source=/dev/null
source "$ENV_FILE"
set +a

NETWORK="$(cfg network)"
NETWORK="${NETWORK:-eip155:84532}"
[[ "$NETWORK" =~ ^eip155:([0-9]+)$ ]] || die "config network must look like eip155:<chainId>, got '$NETWORK'"
CHAIN_ID="${BASH_REMATCH[1]}"

project_name() {
  local factory
  factory="$(cfg splitterFactory | tr '[:upper:]' '[:lower:]')"
  [[ -n "$factory" ]] || die "No splitterFactory in $CONFIG: nothing deployed yet"
  echo "marketplace-${factory:2:10}"
}
compose() { docker compose -p "$(project_name)" --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"; }

if [[ "$DOWN" == 1 ]]; then
  need docker
  step "Stopping $(project_name)"
  compose down
  exit 0
fi

[[ -n "$(cfg treasury)" ]] || die "config treasury is required"
[[ -n "$(cfg taxBps)" ]] || die "config taxBps is required"
[[ "$(cfg acceptedAssets)" != "" && "$(cfg acceptedAssets)" != "[]" ]] || die "config acceptedAssets is required"
[[ -n "${RPC_URL:-}" ]] || die "RPC_URL is required in $ENV_FILE"

RPC_CHAIN="$(curl -fsS -X POST -H 'content-type: application/json' \
  --data '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","params":[]}' "$RPC_URL" |
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(String(parseInt(JSON.parse(s).result,16))))')" ||
  die "RPC_URL ($RPC_URL) did not answer eth_chainId"
[[ "$RPC_CHAIN" == "$CHAIN_ID" ]] || die "RPC_URL is chain $RPC_CHAIN, config network is $NETWORK"

# ── 1. Contracts ─────────────────────────────────────────────────────────────
# forge from PATH, else the Foundry image with the repo mounted (Deploy.s.sol is only allowed to
# write the repo-root config, see foundry.toml fs_permissions).
forge_run() {
  if command -v forge >/dev/null 2>&1; then
    (cd packages/contracts && forge "$@")
  else
    need docker
    local host_repo="$REPO"
    # The image runs as its own non-root user, which can't write a checkout owned by someone
    # else (lib/, out/, the config): run as the caller instead. HOME holds forge's solc cache.
    local user=(--user "$(id -u):$(id -g)" -e HOME=/tmp)
    if command -v cygpath >/dev/null 2>&1; then
      host_repo="$(cygpath -w "$REPO")"
      user=() # Docker Desktop on Windows maps bind-mount ownership itself
    fi
    MSYS_NO_PATHCONV=1 docker run --rm "${user[@]}" \
      -v "$host_repo:/repo" -w /repo/packages/contracts \
      -e PRIVATE_KEY -e MARKETPLACE_CONFIG -e DEPLOYMENT_NAME -e RPC_URL -e ETHERSCAN_API_KEY \
      --entrypoint forge "$FOUNDRY_IMAGE" "$@"
  fi
}

if [[ "$SKIP_CONTRACTS" == 0 ]]; then
  step "Contracts"
  if [[ ! -d packages/contracts/lib/forge-std || ! -d packages/contracts/lib/openzeppelin-contracts ]]; then
    # OpenZeppelin pinned: later releases need solc > 0.8.30 (foundry.toml solc_version).
    echo "Installing Foundry libraries"
    forge_run install --no-git foundry-rs/forge-std OpenZeppelin/openzeppelin-contracts@v5.4.0
  fi

  export MARKETPLACE_CONFIG=../../marketplace.config.json
  FACTORY="$(cfg splitterFactory)"
  if [[ -z "$FACTORY" || "$REDEPLOY" == 1 ]]; then
    [[ -n "${PRIVATE_KEY:-}" ]] || die "PRIVATE_KEY is required to deploy the factory"
    # Deploy.s.sol writes these keys back in place, so they must exist.
    node -e '
      const fs = require("fs"); const p = process.argv[1];
      const c = JSON.parse(fs.readFileSync(p, "utf8"));
      c.splitterFactory ??= ""; c.splitterFactoryDeployBlock ??= 0;
      fs.writeFileSync(p, JSON.stringify(c, null, 2) + "\n");
    ' "$CONFIG"
    export DEPLOYMENT_NAME="${DEPLOYMENT_NAME:-marketplace-$CHAIN_ID-$(date +%Y%m%d-%H%M%S)}"
    verify=()
    [[ -n "${ETHERSCAN_API_KEY:-}" ]] && verify=(--verify --etherscan-api-key "$ETHERSCAN_API_KEY" --chain "$CHAIN_ID")
    echo "Deploying SplitterFactory (record: packages/contracts/deployments/$DEPLOYMENT_NAME.json)"
    forge_run script script/Deploy.s.sol:Deploy --rpc-url "$RPC_URL" --broadcast "${verify[@]}"
    FACTORY="$(cfg splitterFactory)"
    [[ -n "$FACTORY" ]] || die "Deploy finished but $CONFIG has no splitterFactory"
  else
    echo "Keeping factory $FACTORY; syncing its terms with the config"
    PRIVATE_KEY="${FACTORY_OWNER_PK:-${PRIVATE_KEY:-}}"
    [[ -n "$PRIVATE_KEY" ]] || die "FACTORY_OWNER_PK or PRIVATE_KEY is required to sync terms"
    export PRIVATE_KEY
    forge_run script script/SyncTerms.s.sol:SyncTerms --rpc-url "$RPC_URL" --broadcast
  fi
fi

FACTORY="$(cfg splitterFactory)"
[[ -n "$FACTORY" ]] || die "No splitterFactory in $CONFIG (run without --skip-contracts)"
DEPLOY_BLOCK="$(cfg splitterFactoryDeployBlock)"

# ── 2. Service ───────────────────────────────────────────────────────────────
SERVICE_PORT="${SERVICE_PORT:-3100}"
LOCAL_SERVICE_URL="http://localhost:$SERVICE_PORT"
if [[ "$SKIP_SERVICE" == 0 ]]; then
  step "marketplace-service ($(project_name))"
  need docker
  compose up -d --build

  echo -n "Waiting for $LOCAL_SERVICE_URL"
  served=""
  for _ in $(seq 1 60); do
    if served="$(curl -fsS "$LOCAL_SERVICE_URL/v1/marketplace/config" 2>/dev/null)"; then break; fi
    served=""
    echo -n .
    sleep 2
  done
  echo
  if [[ -z "$served" ]]; then
    compose logs --tail 50 marketplace-service >&2 || true
    die "marketplace-service did not come up"
  fi
  served_factory="$(node -e 'process.stdout.write(String(JSON.parse(process.argv[1]).splitterFactory ?? ""))' "$served")"
  [[ "${served_factory,,}" == "${FACTORY,,}" ]] ||
    die "Service reports factory $served_factory, config has $FACTORY"
  echo "Service is up and serving factory $FACTORY"

  # The Bee wallet buys every seller's review batch.
  bee_check="${UI_BEE_API_URL:-http://localhost:1633}"
  if wallet="$(curl -fsS "$bee_check/wallet" 2>/dev/null)"; then
    node -e '
      const w = JSON.parse(process.argv[1]);
      if (!(BigInt(w.bzzBalance ?? "0") > 0n)) console.error("WARN: Bee wallet has no xBZZ: review batches cannot be bought");
      if (!(BigInt(w.nativeTokenBalance ?? "0") > 0n)) console.error("WARN: Bee wallet has no xDAI");
    ' "$wallet"
  else
    warn "Bee node at $bee_check did not answer /wallet; the service needs one (BEE_API_URL) for review batches"
  fi
fi

# ── 3. UI ────────────────────────────────────────────────────────────────────
UI_LOG=""
if [[ "$SKIP_UI" == 0 ]]; then
  step "marketplace-ui → Swarm"
  need pnpm
  [[ -n "${POSTAGE_BATCH_ID:-}" ]] || die "POSTAGE_BATCH_ID is required to upload the UI"
  [[ -n "${PUBLIC_SERVICE_URL:-}" ]] ||
    warn "PUBLIC_SERVICE_URL is blank: the UI will show no reputation data"

  factory_lc="$(echo "$FACTORY" | tr '[:upper:]' '[:lower:]')"
  # Real env wins over packages/marketplace-ui/.env for both Vite and deploy-swarm.mjs.
  export VITE_SPLITTER_FACTORY_ADDRESS="$FACTORY"
  export VITE_TREASURY_ADDRESS="" # the UI reads the factory's treasury()
  export VITE_CHAIN_ID="$CHAIN_ID"
  export VITE_MARKETPLACE_SERVICE_URL="${PUBLIC_SERVICE_URL:-}"
  identity_registry="$(cfg erc8004.identityRegistry)"
  [[ -n "$identity_registry" ]] && export VITE_IDENTITY_REGISTRY_ADDRESS="$identity_registry"
  [[ -n "${VITE_RPC_URL:-}" ]] && export VITE_RPC_URL
  export BEE_API_URL="${UI_BEE_API_URL:-http://localhost:1633}"
  export POSTAGE_BATCH_ID
  export SWARM_FEED_PK="${SWARM_FEED_PK:-}"
  export SWARM_FEED_TOPIC="${SWARM_FEED_TOPIC:-swarm-ai-marketplace-ui-$factory_lc}"

  [[ -d node_modules ]] || pnpm install --frozen-lockfile
  UI_LOG="$(mktemp)"
  pnpm --filter @solarpunk/marketplace-ui run deploy 2>&1 | tee "$UI_LOG"
fi

# ── Summary ──────────────────────────────────────────────────────────────────
step "Marketplace deployed"
echo "  Network        : $NETWORK"
echo "  SplitterFactory: $FACTORY (block ${DEPLOY_BLOCK:-?})"
[[ "$SKIP_SERVICE" == 0 ]] && echo "  Service        : $LOCAL_SERVICE_URL (public: ${PUBLIC_SERVICE_URL:-not set})"
if [[ -n "$UI_LOG" ]]; then
  grep -E '^\s+(Reference|Manifest|Contenthash) +:' "$UI_LOG" | sed 's/^ */  UI /' || true
  rm -f "$UI_LOG"
fi
echo "  Stop with      : deploy/marketplace.sh --down"
