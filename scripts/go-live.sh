#!/usr/bin/env bash
# After the v2 deploy: write the address into the README and the house-seat unit, and build the web page for it.
# Usage: scripts/go-live.sh <HushDice address> <deploy block> <house0,house1,house2> <HushChips address>
set -euo pipefail
ADDR="$1"; BLOCK="$2"; HOUSE="$3"; CHIPS="$4"
[[ "$ADDR" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "bad address"; exit 2; }
[[ "$BLOCK" =~ ^[0-9]+$ ]] || { echo "bad block"; exit 2; }
[[ "$CHIPS" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "bad chips address"; exit 2; }
cd "$(dirname "$0")/.."
sed -i "s/__HUSHDICE_ADDRESS__/$ADDR/g; s/__HUSHCHIPS_ADDRESS__/$CHIPS/g" README.md
sed -i "s/^Environment=HUSHDICE_ADDRESS=.*/Environment=HUSHDICE_ADDRESS=$ADDR/" bot/hushdice-bot@.service
sed -i "s/|| \"0x0000000000000000000000000000000000000000\"/|| \"$ADDR\"/; s/VITE_HUSHDICE_DEPLOY_BLOCK || 0)/VITE_HUSHDICE_DEPLOY_BLOCK || $BLOCK)/; s/VITE_HOUSE || \"\")/VITE_HOUSE || \"$HOUSE\")/" web/src/contract.ts
grep -q "$ADDR" web/src/contract.ts && grep -q "$BLOCK" web/src/contract.ts && grep -qi "${HOUSE%%,*}" web/src/contract.ts || { echo "contract.ts not updated"; exit 3; }
(cd web && npm run build)
echo "built web/dist for $ADDR (block $BLOCK)"
