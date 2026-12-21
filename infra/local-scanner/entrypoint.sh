#!/bin/sh
set -eu
freshclam --config-file=/etc/clamav/freshclam.conf
# Clamd SelfCheck reloads changes. The API independently rejects stale signatures.
freshclam --daemon --foreground --checks=12 --config-file=/etc/clamav/freshclam.conf &
exec clamd --config-file=/etc/clamav/clamd.conf
