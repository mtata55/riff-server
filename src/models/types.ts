export interface Participant {
  name: string;
  /**
   * Authenticated email of the participant. Load-bearing for access control
   * (security audit finding #3) — the middleware checks whether the requester's
   * authenticated email matches a participant on the spec. May be null for
   * specs created before the access-control migration; such specs become
   * inaccessible via the HTTP API until an operator backfills the emails.
   */
  email: string | null;
  joinedAt: string;
  lastActiveAt: string;
}

export interface SpecMeta {
  specId: string;
  title: string;
  description: string;
  status: 'drafting' | 'finalized';
  currentVersion: number;
  participants: Participant[];
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  /**
   * Authenticated email of the spec creator. Used for creator-only
   * operations (currently just POST /specs/:specId/invite). May be null for
   * pre-migration specs — operators must backfill manually for those to
   * remain manageable.
   */
  createdByEmail: string | null;
  finalizedAt: string | null;
  finalizedBy: string | null;
  maxVersions: number;
  demo?: boolean;
}

export interface VersionSnapshot {
  version: number;
  createdAt: string;
  createdBy: string;
  message: string;
  content: string;
  sentVia?: string;
}

export interface Reply {
  id: string;
  participantName: string;
  body: string;
  createdAt: string;
  sentVia?: string;
}

export interface Discussion {
  id: string;
  heading: string | null;
  topic: string;
  openedBy: string;
  openedAt: string;
  status: 'open' | 'resolved';
  resolvedBy: string | null;
  resolvedAt: string | null;
  resolution: string | null;
  replies: Reply[];
}

export interface DiscussionsData {
  discussions: Discussion[];
}

export interface ChangelogEvent {
  timestamp: string;
  type: string;
  participant: string;
  summary: string;
  version?: number;
  targetVersion?: number;
  heading?: string;
  discussionId?: string;
  sentVia?: string;
}

export interface ChangelogData {
  events: ChangelogEvent[];
}

export interface Session {
  specId: string;
  participantName: string;
  email?: string;
  enteredAt: string;
  lastActiveAt: string;
  mutationTimestamps: number[];
}

// --- Media Attachments ---

export interface Attachment {
  key: string;
  filename: string;
  contentType: string;
  size: number;
}

// --- Direct Messaging (Riff) ---

export interface DirectMessage {
  id: string;
  threadId: string;
  from: string;
  fromDisplayName: string;
  to: string;
  toDisplayName: string;
  body: string;
  intent: 'fyi' | 'request' | 'coordination' | 'personal';
  context: string | null;
  specId: string | null;
  replyTo: string | null;
  isSender: boolean;
  sentAt: string;
  readAt: string | null;
  notedAt?: string | null;
  sentVia?: string;
  attachments?: Attachment[];
  /**
   * Populated by the PST-2026-011 content sanitizer when the message body
   * contained prompt-injection patterns that were redacted before being
   * returned to an agent. Not persisted — only present on the
   * read-time sanitized projection. Absent/undefined when no classes
   * fired. Agents SHOULD surface this to the user as "sender X tried
   * to inject [class] into their message" so the human is in the loop.
   */
  sanitizedClasses?: string[];
}

export interface DmInbox {
  owner: string;
  messages: DirectMessage[];
}

export interface UserRegistryEntry {
  email: string;
  displayName: string;
  lastSeen: string;
}

export interface UserRegistry {
  users: UserRegistryEntry[];
}

export interface InboxTriage {
  total: number;
  unread: number;
  byIntent: {
    request: { unread: number; total: number };
    coordination: { unread: number; total: number };
    fyi: { unread: number; total: number };
    personal: { unread: number; total: number };
  };
  actionNeeded: number;
  pendingReply: number;
  latestPreview: string | null;
  statusLine: string;
  groups?: GroupTriage;
}

// --- Invite System ---

export interface OnboardingContext {
  tone: 'thoughtful' | 'provocation' | 'fun' | 'custom';
  // Work path (thoughtful/provocation)
  recipientExpertise?: string;
  decision?: string;
  currentThinking?: string;
  // Fun path
  funFormat?: 'would-you-rather' | 'finish-sentence' | 'roast-me' | 'knock-knock';
}

export interface NudgeState {
  noReplyNudgeSentAt?: string;
  followUpNudgeSentAt?: string;
  suppressed?: boolean;
}

export interface MagicInvite {
  passkeyInvite?: boolean;
  specId?: string;
  token: string;           // mtk_ + crypto.randomBytes(32).toString('base64url')
  email: string;           // recipient email (lowercase, validated)
  invitedBy: string;       // inviter email
  inviterName: string;     // inviter display name
  createdAt: string;       // ISO timestamp
  expiresAt: string;       // createdAt + 48h
  emailVerified: boolean;  // true after landing page visit (tracked, not gated)
  claimedAt: string | null; // set when token exchanged for API key
  onboardingContext?: OnboardingContext | null;
  nudgeState?: NudgeState | null;
}

// --- Group Messaging ---

export interface Group {
  id: string;                    // grp_XXXXXX
  name: string;
  purpose: string | null;
  createdBy: string;
  createdAt: string;
  status: 'active' | 'archived';
  members: GroupMember[];
  linkedSpecs: string[];
}

export interface GroupMember {
  email: string;
  displayName: string;
  joinedAt: string;
  lastReadAt: string | null;    // timestamp watermark (survives ring buffer eviction)
  notedThreads: string[];
}

export interface GroupMessage {
  id: string;                    // gm_XXXXXX
  groupId: string;
  from: string;
  fromDisplayName: string;
  body: string;                  // max 5000 chars
  intent: 'fyi' | 'request' | 'coordination';
  context: string | null;        // max 500 chars
  threadId: string;
  replyTo: string | null;
  mentions: string[];
  sentAt: string;
  sentVia?: string;
  attachments?: Attachment[];
  /** PST-2026-011: see DirectMessage.sanitizedClasses. Read-time only. */
  sanitizedClasses?: string[];
}

export interface GroupTriage {
  total: number;
  withUnread: number;
  mentions: number;
  pendingReply: number;
  groups: { groupId: string; name: string; unreadCount: number }[];
}

export interface NotificationPreferences {
  dm: boolean;
  group: boolean;
  group_mention: boolean;
  discussion: boolean;
  /** Security alerts: new sign-ins, token theft, bulk reads, finalize/rollback. */
  security: boolean;
}

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  dm: true,
  group: false,
  group_mention: true,
  discussion: true,
  security: true,
};

export interface FinalizedOutput {
  specId: string;
  title: string;
  version: number;
  finalizedAt: string;
  finalizedBy: string;
  participants: string[];
  content: string;
  resolvedDiscussions: {
    topic: string;
    heading: string | null;
    resolution: string | null;
    openedBy: string;
  }[];
  openItems: {
    topic: string;
    heading: string | null;
    openedBy: string;
  }[];
  versionCount: number;
  editHistory: {
    version: number;
    by: string;
    message: string;
  }[];
}
