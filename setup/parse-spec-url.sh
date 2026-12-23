#!/bin/bash
# Shared URL parser for riff:// deep links.
# Sourced by macOS run-claude.command and Linux handler.
#
# Usage:
#   source parse-spec-url.sh
#   parse_spec_url "riff://host/specId?d=disc-abc"
#   echo "$SC_HOST $SPEC_ID $DISC_ID"

parse_spec_url() {
  local url="$1"

  # Strip scheme (support both riff:// and legacy spec-collab://)
  local url_path="${url#riff://}"
  url_path="${url_path#spec-collab://}"

  # Split off query string
  local url_no_query="${url_path%%\?*}"
  local query_string="${url_path#*\?}"
  if [ "$query_string" = "$url_path" ]; then
    query_string=""
  fi

  # Extract hostname and spec ID
  SC_HOST="${url_no_query%%/*}"
  SPEC_ID="${url_no_query#*/}"

  # Extract discussion ID from ?d= param
  DISC_ID=""
  if [ -n "$query_string" ]; then
    DISC_ID=$(echo "$query_string" | tr '&' '\n' | grep '^d=' | head -1 | cut -d= -f2)
  fi
}
