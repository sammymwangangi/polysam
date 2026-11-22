#!/bin/bash
set -eu
stage=/home/limitlesssoftwares/sammy/.dashboard-stream-stage-20261121-v2
mkdir -p -m 700 "$stage"
tar -xzf /tmp/dashboard-stream-v2-20261121.tgz -C "$stage"
python3 "$stage/scripts/deploy-dashboard-stream.py" "$stage"
