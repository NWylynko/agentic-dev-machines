#!/usr/bin/env bash
# Smoke tests the images of all six roles, as docker-bake.hcl names them on this
# machine: the suite `images` of dejavu.json (ADM-304).
set -euo pipefail

# role-smoke.mjs leaves a check out without these. One pass stands for all checks,
# so here that is an error. 126, because it says nothing about the code: Déjà vu
# records no such exit as a failure.
for needed in /dev/fuse /var/run/docker.sock; do
  if [ ! -e "$needed" ]; then
    echo "Without $needed some smoke tests would be left out." >&2
    exit 126
  fi
done

for role in adm-control adm-repositories adm-workspace adm-code adm-bot adm-dev; do
  node image/role-smoke.mjs "$role:ci" "$role"
done
