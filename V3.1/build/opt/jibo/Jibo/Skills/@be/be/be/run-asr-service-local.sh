#!/bin/sh

# Run jibo-asr-service using the *writable* config under Skills.
# This avoids relying on /usr/local/etc (often read-only on device).

exec /usr/local/bin/jibo-asr-service -c /opt/jibo/Jibo/Skills/@be/be/be/jibo-asr-service.local.json
