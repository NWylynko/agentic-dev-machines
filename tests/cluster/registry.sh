#!/bin/sh
# Serves the image registry kept in folder $1 on 127.0.0.1:5000, on a CI runner
# (ADM-191): a pull request's image job fills it, and its cluster job reads it.
set -eu
. "$(dirname "$0")/download.sh"
image=docker.io/library/registry:3.1.3@sha256:29172d09b5bc18e830ee72cb587f969766f6305b479daacab52575e1bbc27469
pull_image "$image"
docker run --detach --name adm-ci-registry --publish 127.0.0.1:5000:5000 \
  --volume "$1:/var/lib/registry" "$image"
for i in $(seq 1 50); do
  curl -fs http://127.0.0.1:5000/v2/ >/dev/null && exit 0
  sleep 0.2
done
docker logs adm-ci-registry >&2
exit 1
