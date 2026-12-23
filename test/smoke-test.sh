#!/bin/bash
# Group messaging smoke test
# Run: npm run dev (in another terminal), then: bash test/smoke-test.sh

set -e
BASE="http://localhost:3100/api"
TS=$(date +%s)
EMAIL="smoke-${TS}@test.com"
ALICE="alice-${TS}@test.com"
BOB="bob-${TS}@test.com"

echo "=== Group Messaging Smoke Test ==="
echo "Sender: $EMAIL"
echo "Members: $ALICE, $BOB"
echo ""

# 1. Create group
echo "--- 1. Create group ---"
CREATE=$(curl -sf -X POST "$BASE/groups" \
  -H 'Content-Type: application/json' \
  -d "{\"senderEmail\":\"$EMAIL\",\"name\":\"Smoke Test Group\",\"purpose\":\"REST vs GraphQL\",\"members\":[\"$ALICE\",\"$BOB\"]}")
GRP=$(echo "$CREATE" | jq -r .group.id)
echo "Group ID: $GRP"
echo "Members: $(echo "$CREATE" | jq -r '[.group.members[].email] | join(", ")')"
echo ""

# 2. Send opening message
echo "--- 2. Send opening message ---"
MSG1=$(curl -sf -X POST "$BASE/groups/$GRP/messages" \
  -H 'Content-Type: application/json' \
  -d "{\"senderEmail\":\"$EMAIL\",\"body\":\"We need to decide REST vs GraphQL. Beta target: April 15.\",\"intent\":\"request\",\"mentions\":[\"$ALICE\",\"$BOB\"]}")
MSG1_ID=$(echo "$MSG1" | jq -r .message.id)
echo "Message ID: $MSG1_ID"
echo "Thread ID: $(echo "$MSG1" | jq -r .message.threadId)"
echo ""

# 3. Alice replies in thread
echo "--- 3. Alice replies ---"
MSG2=$(curl -sf -X POST "$BASE/groups/$GRP/messages" \
  -H 'Content-Type: application/json' \
  -d "{\"senderEmail\":\"$ALICE\",\"body\":\"REST. We have 47 existing REST endpoints. GraphQL has no production resolvers.\",\"intent\":\"fyi\",\"replyTo\":\"$MSG1_ID\"}")
echo "Alice's reply: $(echo "$MSG2" | jq -r .message.id)"
echo "Same thread: $(echo "$MSG2" | jq -r .message.threadId)"
echo ""

# 4. Bob replies in thread
echo "--- 4. Bob replies ---"
MSG3=$(curl -sf -X POST "$BASE/groups/$GRP/messages" \
  -H 'Content-Type: application/json' \
  -d "{\"senderEmail\":\"$BOB\",\"body\":\"Agree with Alice. REST for CRUD, composite endpoint for aggregation.\",\"intent\":\"fyi\",\"replyTo\":\"$MSG1_ID\"}")
echo "Bob's reply: $(echo "$MSG3" | jq -r .message.id)"
echo ""

# 5. Check inbox as sender (should see Alice + Bob's replies as unread)
echo "--- 5. Sender checks inbox (unread) ---"
INBOX=$(curl -sf "$BASE/groups/$GRP/messages?email=$EMAIL&unreadOnly=true")
echo "Unread for sender: $(echo "$INBOX" | jq .unreadForYou)"
echo "Mentions for sender: $(echo "$INBOX" | jq .mentionsForYou)"
echo "Messages returned: $(echo "$INBOX" | jq '.messages | length')"
echo ""

# 6. Mark as read
echo "--- 6. Sender marks as read ---"
curl -sf "$BASE/groups/$GRP/messages?email=$EMAIL&markRead=true&unreadOnly=false" > /dev/null
INBOX2=$(curl -sf "$BASE/groups/$GRP/messages?email=$EMAIL&unreadOnly=true")
echo "Unread after marking: $(echo "$INBOX2" | jq .unreadForYou)"
echo ""

# 7. Check triage for Bob (should have unread + mention)
echo "--- 7. Bob's triage ---"
TRIAGE=$(curl -sf "$BASE/dm/triage?email=$BOB")
echo "Status line: $(echo "$TRIAGE" | jq -r .statusLine)"
echo "Groups total: $(echo "$TRIAGE" | jq .groups.total)"
echo "Groups with unread: $(echo "$TRIAGE" | jq .groups.withUnread)"
echo "Group mentions: $(echo "$TRIAGE" | jq .groups.mentions)"
echo ""

# 8. Bob notes the thread
echo "--- 8. Bob notes the thread ---"
NOTED=$(curl -sf -X POST "$BASE/groups/$GRP/noted" \
  -H 'Content-Type: application/json' \
  -d "{\"senderEmail\":\"$BOB\",\"threadId\":\"$MSG1_ID\"}")
echo "Noted: $(echo "$NOTED" | jq .noted)"

# Verify triage after noting
TRIAGE2=$(curl -sf "$BASE/dm/triage?email=$BOB")
echo "Bob's unread groups after noting: $(echo "$TRIAGE2" | jq .groups.withUnread)"
echo ""

# 9. New message re-surfaces the noted thread
echo "--- 9. Re-surface test ---"
curl -sf -X POST "$BASE/groups/$GRP/messages" \
  -H 'Content-Type: application/json' \
  -d "{\"senderEmail\":\"$ALICE\",\"body\":\"What about SSE for the 2 real-time endpoints?\",\"intent\":\"request\",\"replyTo\":\"$MSG1_ID\"}" > /dev/null
TRIAGE3=$(curl -sf "$BASE/dm/triage?email=$BOB")
echo "Bob's unread groups after re-surface: $(echo "$TRIAGE3" | jq .groups.withUnread)"
echo ""

# 10. List members
echo "--- 10. List members ---"
MEMBERS=$(curl -sf "$BASE/groups/$GRP/members?email=$EMAIL")
echo "Member count: $(echo "$MEMBERS" | jq '.members | length')"
echo "Members: $(echo "$MEMBERS" | jq -r '[.members[].email] | join(", ")')"
echo ""

# 11. Add a member
echo "--- 11. Add Carol ---"
CAROL="carol-${TS}@test.com"
ADD=$(curl -sf -X POST "$BASE/groups/$GRP/members" \
  -H 'Content-Type: application/json' \
  -d "{\"senderEmail\":\"$EMAIL\",\"email\":\"$CAROL\"}")
echo "Added: $(echo "$ADD" | jq .added)"
MEMBERS2=$(curl -sf "$BASE/groups/$GRP/members?email=$EMAIL")
echo "Member count now: $(echo "$MEMBERS2" | jq '.members | length')"
echo ""

# 12. Self-removal
echo "--- 12. Carol leaves ---"
REMOVE=$(curl -sf -X DELETE "$BASE/groups/$GRP/members/$CAROL?email=$CAROL")
echo "Removed: $(echo "$REMOVE" | jq .removed)"
MEMBERS3=$(curl -sf "$BASE/groups/$GRP/members?email=$EMAIL")
echo "Member count now: $(echo "$MEMBERS3" | jq '.members | length')"
echo ""

# 13. List groups
echo "--- 13. List groups for sender ---"
curl -s "$BASE/groups?email=$EMAIL" > /tmp/riff-smoke-groups.json
echo "Group count: $(jq '.groups | length' /tmp/riff-smoke-groups.json)"
echo "Group names: $(jq -r '[.groups[].name] | join(", ")' /tmp/riff-smoke-groups.json)"
rm -f /tmp/riff-smoke-groups.json
echo ""

# 14. Spec bridge
echo "--- 14. Spec bridge ---"
SPEC=$(curl -sf -X POST "$BASE/specs" \
  -H 'Content-Type: application/json' \
  -d "{\"title\":\"API Design Decision\",\"description\":\"REST for 12/14 endpoints\",\"participantName\":\"Smoke\",\"sourceGroupId\":\"$GRP\"}")
SPEC_ID=$(echo "$SPEC" | jq -r .specId)
echo "Spec ID: $SPEC_ID"
CHANGELOG=$(curl -sf "$BASE/specs/$SPEC_ID/changelog")
SUMMARY=$(echo "$CHANGELOG" | jq -r '.events[0].summary')
echo "Changelog: $SUMMARY"
if echo "$SUMMARY" | grep -q "$GRP"; then
  echo "Provenance: GROUP ID FOUND in changelog"
else
  echo "WARNING: Group ID NOT in changelog"
fi
echo ""

# 15. Web UI check
echo "--- 15. Web UI ---"
HTTP_CODE=$(curl -sf -o /dev/null -w "%{http_code}" "http://localhost:3100/")
echo "GET / status: $HTTP_CODE"
echo ""

echo "=== SMOKE TEST COMPLETE ==="
echo "Group: $GRP"
echo "Spec: $SPEC_ID"
echo "All endpoints exercised."
