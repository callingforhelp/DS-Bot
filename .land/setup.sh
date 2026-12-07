#!/bin/bash
# land starts with git and python3 only; the suite needs Node plus the pinned
# plugin, link, and DeepSeek Harness dependencies installed while the network is on.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive

apt-get update -qq
# bubblewrap is the Linux runner the code-mode sandbox tests probe.
apt-get install -y -qq --no-install-recommends \
  ca-certificates \
  curl \
  xz-utils \
  git \
  python3 \
  build-essential \
  bubblewrap

curl -fsSL --retry 5 --retry-delay 2 --retry-all-errors https://nodejs.org/dist/v24.22.0/node-v24.22.0-linux-x64.tar.xz \
  | tar -xJ -C /usr/local --strip-components=1
node --version
npm --version

git config --system --add safe.directory '*'

npm ci --prefix ds-bot --no-fund --no-audit
npm ci --prefix link --no-fund --no-audit
(cd ds-bot && npm run harness)
