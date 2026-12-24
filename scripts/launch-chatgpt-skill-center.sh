#!/bin/sh
set -u

SKILL_CENTER_APP_NAME=${SKILL_CENTER_APP_NAME:-Skills Manager}
CHATGPT_APP_NAME=${CHATGPT_APP_NAME:-Codex}
status=0

open -a "$SKILL_CENTER_APP_NAME" || status=$?
open -a "$CHATGPT_APP_NAME" || status=$?
exit "$status"
