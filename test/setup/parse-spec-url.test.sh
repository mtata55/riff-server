#!/bin/bash
# Unit tests for the shared parse_spec_url function
set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_DIR="$(dirname "$(dirname "$SCRIPT_DIR")")"

# Source the parser
source "$REPO_DIR/setup/parse-spec-url.sh"

PASS=0
FAIL=0

assert_eq() {
  local desc="$1" expected="$2" actual="$3"
  if [ "$expected" = "$actual" ]; then
    echo "  ✓ $desc"
    PASS=$((PASS + 1))
  else
    echo "  ✗ $desc: expected '$expected', got '$actual'"
    FAIL=$((FAIL + 1))
  fi
}

echo "=== parse_spec_url tests ==="

echo ""
echo "Test 1: Basic URL (localhost)"
parse_spec_url "riff://localhost:3100/my-spec-id"
assert_eq "hostname" "localhost:3100" "$SC_HOST"
assert_eq "specId" "my-spec-id" "$SPEC_ID"
assert_eq "discId (empty)" "" "$DISC_ID"

echo ""
echo "Test 2: URL with discussion param"
parse_spec_url "riff://host/specId?d=disc-abc"
assert_eq "hostname" "host" "$SC_HOST"
assert_eq "specId" "specId" "$SPEC_ID"
assert_eq "discId" "disc-abc" "$DISC_ID"

echo ""
echo "Test 3: Multi-segment host"
parse_spec_url "riff://spec.example.com/specId"
assert_eq "hostname" "spec.example.com" "$SC_HOST"
assert_eq "specId" "specId" "$SPEC_ID"
assert_eq "discId (empty)" "" "$DISC_ID"

echo ""
echo "Test 4: Trailing params (no bleed)"
parse_spec_url "riff://host/specId?d=disc-abc&extra=1"
assert_eq "hostname" "host" "$SC_HOST"
assert_eq "specId" "specId" "$SPEC_ID"
assert_eq "discId" "disc-abc" "$DISC_ID"

echo ""
echo "Test 5: Full realistic URL"
parse_spec_url "riff://app.getriff.org/claude-code-dm-cuaO?d=disc-x7f3q2"
assert_eq "hostname" "app.getriff.org" "$SC_HOST"
assert_eq "specId" "claude-code-dm-cuaO" "$SPEC_ID"
assert_eq "discId" "disc-x7f3q2" "$DISC_ID"

echo ""
echo "Test 6: Legacy spec-collab:// scheme (backward compat)"
parse_spec_url "spec-collab://example.com/test-spec-abc1"
assert_eq "hostname" "example.com" "$SC_HOST"
assert_eq "specId" "test-spec-abc1" "$SPEC_ID"
assert_eq "discId (empty)" "" "$DISC_ID"

echo ""
echo "=== Results: $PASS passed, $FAIL failed ==="
[ "$FAIL" -eq 0 ] || exit 1
