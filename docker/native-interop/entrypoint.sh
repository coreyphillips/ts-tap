#!/bin/sh
set -eu
mkdir -p /data
rm -f /data/ready
exec tapd-integrated "$@"
