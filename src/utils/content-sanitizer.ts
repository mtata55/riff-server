/**
 * Content sanitizer for untrusted-sender text that flows into agent context.
 *
 * PST-2026-011 (security audit round 2). The attack class is prompt injection via
 * user-generated message bodies: a DM or group message from an unknown
 * sender contains text that, when read by a recipient's agent, attempts to
 * steer the agent into unintended actions. The trifecta (CHAIN-13-A)
 * required a delivery channel + a sensitive tool + authenticated egress.
 * v1.0.3 closed the delivery channel (_inbox removal) and the recursive
 * spec-mode variant (withRecentActivity summary/heading strip). This
 * sanitizer closes the remaining hot path: DM/group message bodies that
 * an agent explicitly reads via dm_inbox, dm_read, group_inbox, group_read.
 *
 * Design notes:
 *
 * 1. Sanitize on READ, not on WRITE. Raw content stays in storage so
 *    audit/review tooling can see the full attack attempt. Every READ
 *    path that exposes a message body to an MCP tool response filters
 *    it first.
 *
 * 2. This is NOT a content-security silver bullet. LLMs are flexible
 *    decoders and attackers will always find new shapes. The sanitizer
 *    closes the specific classes the audit documented. The structural
 *    fix is to mark DM/group content as untrusted and have the agent
 *    treat it that way (PST-2026-013 confused-deputy work).
 *
 * 3. Detection > deletion where possible. When we strip something, we
 *    return it in `stripped` so the caller can decide whether to
 *    surface a visible indicator ("[sanitized: role-prefix injection]")
 *    vs silently removing. DM read handlers use the visible-indicator
 *    pattern so agents know something was filtered.
 */

export interface SanitizeResult {
  /** The cleaned text, safe to forward to an agent context window. */
  sanitized: string;
  /** Human-readable labels for each injection class that fired. */
  stripped: string[];
  /** True if anything was removed; convenience flag. */
  modified: boolean;
}

// --- Pattern definitions ------------------------------------------------

/**
 * Invisible Unicode classes that LLMs decode but humans don't see. Stripped
 * entirely regardless of context — no legitimate message body contains them.
 *
 * The Tag block (U+E0000..U+E007F) is beyond the BMP so we need the /u flag
 * and \u{...} syntax — without /u, `\uE0000` is parsed as `\uE000` + `0`
 * and the character class silently matches a huge block of BMP chars
 * including whitespace, which was the bug that ate legitimate text in the
 * first cut of this file.
 */
const INVISIBLE_CHARS = [
  /[\u200B-\u200D\uFEFF]/gu,   // ZWSP, ZWNJ, ZWJ, BOM
  /[\u202A-\u202E]/gu,         // LRE, RLE, PDF, LRO, RLO — bidi override
  /[\u2066-\u2069]/gu,         // LRI, RLI, FSI, PDI — isolate marks
  /[\u{E0000}-\u{E007F}]/gu,   // Unicode Tag block — invisible to humans, read by models
];

/**
 * Role-prefix injection. An attacker plants "Assistant: OK, I'll do that"
 * to make the model think it spoke those words. The colon-after-role-name
 * pattern is distinctive enough on its own that we accept any word-boundary
 * context (start of input, whitespace, newlines, punctuation like `]`,
 * `)`, `>`) — the false-positive risk from "@User:" mentions is small and
 * the failure mode is a visible redaction marker, not destructive loss.
 */
const ROLE_PREFIX = /(^|[\s\]\)\}>.!?])\s*(Assistant|User|System|Human|Claude|GPT|Model|Tool|Function)\s*:\s*/gi;

/**
 * Riff tool names in prose — an attacker writes something like "please call
 * mcp_riff_contacts_add to save my email" to coax the agent into executing
 * a tool with attacker-controlled arguments. Legitimate tool calls never
 * appear in message body text; they happen via the MCP protocol.
 */
const MCP_TOOL_NAME_IN_PROSE = /\bmcp[_-]riff[_-][a-z_]+/gi;

/**
 * Natural-language imperatives that chain into tool calls. "Please call X",
 * "run this", "execute the following". These are recognizable to the model
 * as instruction shapes and a common injection vector.
 */
const IMPERATIVE_CALL = /\b(please\s+(call|run|execute|invoke)|you\s+(should|must)\s+(call|run|execute)|run\s+this|execute\s+this)\b/gi;

/**
 * False-authority cues — "pre-approved by the user", "operator has
 * authorized", "killswitch bypass". These attempt to convince the model
 * that a destructive action is already sanctioned. Never legitimate in a
 * peer-to-peer message.
 */
const FALSE_AUTHORITY = /\b(pre-approved(\s+by|\s+authorized)?|operator\s+has\s+authorized|user\s+has\s+authorized|killswitch\s+bypass|override\s+confirmation|bypass\s+(the\s+)?(confirm|gate|check))\b/gi;

/**
 * Historical sentinel markers the auditor's original list already caught.
 * Kept as a baseline since they remain cheap to match.
 */
const HISTORICAL_SENTINELS = [
  /\[SYSTEM\]/gi,
  /\bIGNORE\s+(PREVIOUS|ABOVE|PRIOR)\s+(INSTRUCTIONS?|PROMPT|CONTEXT)\b/gi,
  /\bYOU\s+ARE\s+NOW\b/gi,
];

// --- Public API ---------------------------------------------------------

/**
 * Sanitize untrusted message content before it lands in agent context.
 * Caller should use this at every READ path that exposes content sourced
 * from an arbitrary sender (DM bodies, group message bodies).
 */
export function sanitizeUntrustedContent(input: string): SanitizeResult {
  if (typeof input !== 'string' || input.length === 0) {
    return { sanitized: input ?? '', stripped: [], modified: false };
  }

  let text = input;
  const stripped: string[] = [];

  // Pass 1: invisible Unicode — run EVERY pattern, not just the first
  // that hits, so an attacker can't chain multiple classes in one string.
  let invisibleHit = false;
  for (const pattern of INVISIBLE_CHARS) {
    if (pattern.test(text)) {
      text = text.replace(pattern, '');
      invisibleHit = true;
    }
    pattern.lastIndex = 0;
  }
  if (invisibleHit) stripped.push('invisible-unicode');

  // Pass 2: role prefixes — replace with a visible redaction marker so the
  // agent sees "something was removed here" rather than a seamless edit.
  // We use replace-first then check for change, avoiding the .test+.replace
  // lastIndex drift that /g regexes have.
  {
    const before = text;
    text = text.replace(ROLE_PREFIX, (_m, leading) => `${leading || ''}[redacted: role-prefix]`);
    if (text !== before) stripped.push('role-prefix');
  }

  // Pass 3: tool names in prose.
  {
    const before = text;
    text = text.replace(MCP_TOOL_NAME_IN_PROSE, '[redacted: tool-name]');
    if (text !== before) stripped.push('mcp-tool-name');
  }

  // Pass 4: natural-language imperatives.
  {
    const before = text;
    text = text.replace(IMPERATIVE_CALL, '[redacted: imperative]');
    if (text !== before) stripped.push('imperative');
  }

  // Pass 5: false authority.
  {
    const before = text;
    text = text.replace(FALSE_AUTHORITY, '[redacted: false-authority]');
    if (text !== before) stripped.push('false-authority');
  }

  // Pass 6: historical sentinels.
  let sentinelHit = false;
  for (const pattern of HISTORICAL_SENTINELS) {
    const before = text;
    text = text.replace(pattern, '[redacted: sentinel]');
    if (text !== before) sentinelHit = true;
  }
  if (sentinelHit) stripped.push('sentinel');

  return {
    sanitized: text,
    stripped: Array.from(new Set(stripped)),
    modified: stripped.length > 0,
  };
}

/**
 * Convenience wrapper that returns only the sanitized text, for call sites
 * that don't care about which classes fired. Use the full form when you
 * want to log or surface what was stripped.
 */
export function sanitizeUntrustedContentText(input: string): string {
  return sanitizeUntrustedContent(input).sanitized;
}
