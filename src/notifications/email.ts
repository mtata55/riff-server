import { Resend } from 'resend';
import { filterDummyRecipients } from './email-filter.js';
import { eventBus } from '../sse/event-bus.js';
import * as specStore from '../store/spec-store.js';
import * as userRegistry from '../store/user-registry.js';
import * as groupStore from '../store/group-store.js';
import * as preferencesStore from '../store/preferences-store.js';
import * as inviteStore from '../store/invite-store.js';
import type { SSEEvent } from '../sse/event-bus.js';

const NOTIFY_EVENTS = new Set(['discussion_opened', 'discussion_replied', 'discussion_resolved', 'dm_received', 'group_message']);

const ACTION_LABELS: Record<string, string> = {
  discussion_opened: 'opened a discussion',
  discussion_replied: 'replied to a discussion',
  discussion_resolved: 'resolved a discussion',
};

function truncate(text: string, max = 100): string {
  if (text.length <= max) return text;
  return text.slice(0, max) + '…';
}

function escapeHtml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function getContentPreview(
  specId: string,
  event: SSEEvent,
): Promise<string> {
  const discussionsData = await specStore.readDiscussions(specId);
  const discussionId = event.data.discussionId as string;
  const discussion = discussionsData.discussions.find(d => d.id === discussionId);
  if (!discussion) return '';

  if (event.type === 'discussion_opened') {
    const firstReply = discussion.replies[0];
    return firstReply ? truncate(firstReply.body) : '';
  }

  if (event.type === 'discussion_replied') {
    const replyId = event.data.replyId as string;
    const reply = discussion.replies.find(r => r.id === replyId);
    return reply ? truncate(reply.body) : '';
  }

  if (event.type === 'discussion_resolved') {
    return discussion.resolution ? truncate(discussion.resolution) : '';
  }

  return '';
}

export async function sendInviteEmail(params: {
  specId: string;
  specTitle: string;
  invitedBy: string;
  recipients: Array<{ name: string; email: string }>;
  baseUrl: string;
}): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return false;
  if (params.recipients.length === 0) return false;

  const resend = new Resend(apiKey);
  const fromEmail = process.env.RIFF_FROM_EMAIL || process.env.SPEC_COLLAB_FROM_EMAIL || 'notifications@riff.dev';

  const subject = `${params.invitedBy} added you to "${params.specTitle}"`;
  const browserUrl = `${params.baseUrl}/#/spec/${params.specId}`;
  const openUrl = `${params.baseUrl}/open/${params.specId}`;
  const terminalCmd = `claude "/spec ${browserUrl}"`;

  const text = [
    `${params.invitedBy} added you to the spec "${params.specTitle}".`,
    '',
    `Open in Claude Code: ${openUrl}`,
    `View in browser: ${browserUrl}`,
    '',
    `Or paste in terminal: ${terminalCmd}`,
  ].join('\n');

  const safeInviter = escapeHtml(params.invitedBy);
  const safeTitle = escapeHtml(params.specTitle);
  const safeCmd = escapeHtml(terminalCmd);

  let html = `<p>${safeInviter} added you to the spec &ldquo;${safeTitle}&rdquo;.</p>`;
  html += `<p style="margin-top:16px"><a href="${openUrl}">Open in Claude Code</a> · <a href="${browserUrl}">View in browser</a></p>`;
  html += `<p style="color:#888;font-size:13px">Or paste in terminal: <code>${safeCmd}</code></p>`;

  const emails = filterDummyRecipients(params.recipients.map(r => r.email));
  if (emails.length === 0) return false;
  try {
    const result = await resend.emails.send({
      from: fromEmail,
      to: emails[0],
      ...(emails.length > 1 ? { cc: emails.slice(1) } : {}),
      subject,
      text,
      html,
    });
    return !!result.data?.id && !result.error;
  } catch (err) {
    console.error('Invite email failed:', (err as Error).message);
    return false;
  }
}

export async function sendRiffInviteEmail(params: {
  token: string;
  recipientEmail: string;
  inviterName: string;
  inviterEmail: string;
  baseUrl: string;
  messagePreview?: string;
}): Promise<boolean> {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) return false;

  const resend = new Resend(apiKey);
  const fromEmail = process.env.RIFF_FROM_EMAIL || process.env.SPEC_COLLAB_FROM_EMAIL || 'notifications@riff.dev';
  const magicLink = `${params.baseUrl}/invite/${params.token}`;

  const safeInviterName = escapeHtml(params.inviterName);
  const preview = params.messagePreview ? truncate(params.messagePreview, 120) : '';
  const safePreview = escapeHtml(preview);

  const subject = `${params.inviterName} sent you a message`;

  const text = [
    `${params.inviterName} riffed you.`,
    ...(preview ? ['', `"${preview}"`] : []),
    '',
    `30 seconds to set up:`,
    '',
    `  ${magicLink}`,
    '',
    'Link expires in 48 hours.',
  ].join('\n');

  const html = [
    `<p><strong>${safeInviterName}</strong> riffed you.</p>`,
    ...(safePreview ? [`<blockquote style="border-left:3px solid #ddd;padding-left:12px;color:#555;margin:12px 0;font-style:italic">${safePreview}</blockquote>`] : []),
    `<p style="margin:24px 0"><a href="${magicLink}" style="background:#000;color:#fff;padding:14px 28px;text-decoration:none;border-radius:6px;display:inline-block;font-size:15px">Read it</a></p>`,
    `<p style="color:#888;font-size:13px">30 seconds to set up. Link expires in 48 hours.</p>`,
  ].join('\n');

  const to = filterDummyRecipients([params.recipientEmail]);
  if (to.length === 0) return false;
  try {
    const result = await resend.emails.send({ from: fromEmail, to, subject, text, html });
    return !!result.data?.id && !result.error;
  } catch (err) {
    console.error('Riff invite email failed:', (err as Error).message);
    return false;
  }
}

export function initNotifications(): void {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    console.log('Email notifications disabled (RESEND_API_KEY not set)');
    return;
  }

  const resend = new Resend(apiKey);
  const fromEmail = process.env.RIFF_FROM_EMAIL || process.env.SPEC_COLLAB_FROM_EMAIL || 'notifications@riff.dev';
  const baseUrl = process.env.RIFF_BASE_URL || process.env.SPEC_COLLAB_BASE_URL || 'http://localhost:3100';

  console.log('Email notifications enabled');

  eventBus.on('*', async (specId: string, event: SSEEvent) => {
    if (!NOTIFY_EVENTS.has(event.type)) return;

    // DM events — handle BEFORE any spec lookups (specId is "dm:email", not a real spec)
    if (event.type === 'dm_received') {
      try {
        const from = event.data.from as string;
        const fromDisplayName = (event.data.fromDisplayName as string) || from;
        // specId for DM events is "dm:<recipient_email>"
        const recipientEmail = specId.startsWith('dm:') ? specId.slice(3) : null;
        if (!recipientEmail) return;

        // For registered users, check their DM notification preference
        // For new users (not yet registered), always send — every inbound DM is a reason to join
        // BUT skip if invite was just created (within 30s) — invite email covers that first contact
        const recipientUser = await userRegistry.getUser(recipientEmail);
        if (recipientUser) {
          const prefs = await preferencesStore.getPreferences(recipientEmail);
          if (!prefs.dm) return;
        } else {
          const pendingInvite = await inviteStore.findPendingInvite(recipientEmail);
          if (pendingInvite) {
            const inviteAge = Date.now() - new Date(pendingInvite.createdAt).getTime();
            if (inviteAge < 30_000) return; // Fresh invite — invite email handles it
          }
        }

        const senderLabel = escapeHtml(fromDisplayName);
        const preview = (event.data.preview as string) || '';
        const safePreview = escapeHtml(preview);
        const subject = `New riff from ${fromDisplayName}`;
        const text = [
          `${fromDisplayName} sent you a riff.`,
          ...(preview ? ['', `"${preview}${preview.length >= 80 ? '…' : ''}"`] : []),
          '',
          'In Claude Code: "check my riffs"',
          '',
          `Or view in browser: ${baseUrl}/#/dm`,
        ].join('\n');
        const html = `<p><strong>${senderLabel}</strong> sent you a riff.</p>` +
          (safePreview ? `<blockquote style="border-left:3px solid #ddd;padding-left:12px;color:#555;margin:12px 0">${safePreview}${preview.length >= 80 ? '&hellip;' : ''}</blockquote>` : '') +
          `<p style="color:#555">In Claude Code: <code>check my riffs</code></p>` +
          `<p style="color:#888;font-size:13px">Or <a href="${baseUrl}/#/dm">view in browser</a></p>` +
          `<p style="color:#aaa;font-size:12px;margin-top:24px;border-top:1px solid #eee;padding-top:12px">Sent by <a href="${baseUrl}" style="color:#aaa">Riff</a></p>`;

        const to = filterDummyRecipients([recipientEmail]);
        if (to.length === 0) return;
        await resend.emails.send({ from: fromEmail, to, subject, text, html });
      } catch (err) {
        console.error('DM notification email failed:', (err as Error).message);
      }
      return; // Don't fall through to spec notification logic
    }

    // Group message events — specId is "group:<groupId>"
    if (event.type === 'group_message') {
      try {
        const groupId = event.data.groupId as string;
        const senderEmail = (event.data.from as string).toLowerCase().trim();
        const fromDisplayName = (event.data.fromDisplayName as string) || senderEmail;

        const group = await groupStore.readMeta(groupId);
        if (!group) return;

        // Get the actual message to check mentions
        const messages = await groupStore.readMessages(groupId);
        const msg = messages.find(m => m.id === event.data.messageId);
        const mentions = msg?.mentions || [];

        for (const member of group.members) {
          if (member.email === senderEmail) continue;

          const prefs = await preferencesStore.getPreferences(member.email);
          const isMentioned = mentions.includes(member.email);

          // Send if group=true, or if group_mention=true and they're mentioned
          if (!prefs.group && !(prefs.group_mention && isMentioned)) continue;

          const recipientUser = await userRegistry.getUser(member.email);
          if (!recipientUser) continue;

          const safeSender = escapeHtml(fromDisplayName);
          const safeGroupName = escapeHtml(group.name);
          const preview = msg ? truncate(msg.body) : '';
          const safePreview = escapeHtml(preview);

          const subject = isMentioned
            ? `${fromDisplayName} mentioned you in "${group.name}"`
            : `New message in "${group.name}"`;

          const text = [
            `${fromDisplayName} posted in "${group.name}"`,
            ...(preview ? ['', `"${preview}"`] : []),
            '',
            `View in browser: ${baseUrl}/#/groups/${groupId}`,
          ].join('\n');

          const html =
            `<p><strong>${safeSender}</strong> posted in &ldquo;${safeGroupName}&rdquo;</p>` +
            (safePreview ? `<blockquote style="border-left:3px solid #ddd;padding-left:12px;color:#555;margin:12px 0">${safePreview}</blockquote>` : '') +
            `<p style="color:#888;font-size:13px"><a href="${baseUrl}/#/groups/${groupId}">View in browser</a></p>` +
            `<p style="color:#aaa;font-size:12px;margin-top:24px;border-top:1px solid #eee;padding-top:12px">Sent by <a href="${baseUrl}" style="color:#aaa">Riff</a></p>`;

          const to = filterDummyRecipients([member.email]);
          if (to.length === 0) continue;
          await resend.emails.send({ from: fromEmail, to, subject, text, html });
        }
      } catch (err) {
        console.error('Group notification email failed:', (err as Error).message);
      }
      return;
    }

    try {
      const actor = event.data.participant as string;
      const [meta, emails] = await Promise.all([
        specStore.readMeta(specId),
        specStore.readEmails(specId),
      ]);

      // Get recipient emails, excluding the actor
      const allRecipients = Object.entries(emails)
        .filter(([name]) => name !== actor)
        .map(([, email]) => email)
        .filter(Boolean);

      if (allRecipients.length === 0) return;

      // Filter by discussion notification preference
      const recipientChecks = await Promise.all(
        allRecipients.map(async (email) => {
          const prefs = await preferencesStore.getPreferences(email);
          return prefs.discussion ? email : null;
        })
      );
      const recipients = filterDummyRecipients(recipientChecks.filter(Boolean) as string[]);
      if (recipients.length === 0) return;

      const action = ACTION_LABELS[event.type] || event.type;
      const subject = `${actor} ${action} on "${meta.title}"`;

      const discussionId = event.data.discussionId as string;
      const topic = (event.data.topic as string) || '';
      const preview = await getContentPreview(specId, event);

      const browserUrl = `${baseUrl}/#/spec/${specId}/discussions/${discussionId}`;
      const openUrl = `${baseUrl}/open/${specId}?d=${discussionId}`;
      const terminalCmd = `claude "/spec ${baseUrl}/#/spec/${specId}/discussions/${discussionId}"`;

      // Plain text fallback
      const textLines = [
        `${actor} ${action} on "${meta.title}"`,
        '',
      ];
      if (topic) textLines.push(`Topic: ${topic}`);
      if (preview) textLines.push('', preview);
      textLines.push(
        '',
        `Open in Claude Code: ${openUrl}`,
        `View in browser: ${browserUrl}`,
        '',
        `Or paste in terminal: ${terminalCmd}`,
      );

      // HTML email
      const safeActor = escapeHtml(actor);
      const safeTitle = escapeHtml(meta.title);
      const safeTopic = escapeHtml(topic);
      const safePreview = escapeHtml(preview);
      const safeTerminalCmd = escapeHtml(terminalCmd);

      let htmlBody = `<p>${safeActor} ${escapeHtml(action)} on &ldquo;${safeTitle}&rdquo;</p>`;
      if (safeTopic) htmlBody += `<p><strong>Topic:</strong> ${safeTopic}</p>`;
      if (safePreview) htmlBody += `<blockquote style="border-left:3px solid #ccc;padding-left:12px;color:#555;margin:12px 0">${safePreview}</blockquote>`;
      htmlBody += `<p style="margin-top:16px"><a href="${openUrl}">Open in Claude Code</a> · <a href="${browserUrl}">View in browser</a></p>`;
      htmlBody += `<p style="color:#888;font-size:13px">Or paste in terminal: <code>${safeTerminalCmd}</code></p>`;
      htmlBody += `<p style="color:#aaa;font-size:12px;margin-top:24px;border-top:1px solid #eee;padding-top:12px">Sent by <a href="${baseUrl}" style="color:#aaa">Riff</a></p>`;

      await resend.emails.send({
        from: fromEmail,
        to: recipients,
        subject,
        text: textLines.join('\n'),
        html: htmlBody,
      });
    } catch (err) {
      console.error('Notification email failed:', (err as Error).message);
    }
  });
}
