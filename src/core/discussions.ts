import { generateId } from '../utils/id.js';
import { withSpecLock } from '../utils/file-lock.js';
import * as specStore from '../store/spec-store.js';
import * as changelogStore from '../store/changelog-store.js';
import { eventBus } from '../sse/event-bus.js';
import type { Discussion, Reply } from '../models/types.js';

export async function openDiscussion(params: {
  specId: string;
  participantName: string;
  topic: string;
  body: string;
  heading?: string;
  sentVia?: string;
}): Promise<{ discussion: Discussion }> {
  const specDir = specStore.getSpecDir(params.specId);

  return withSpecLock(specDir, async () => {
    const meta = await specStore.readMeta(params.specId);
    if (meta.status === 'finalized') {
      throw new Error('Cannot open discussion on a finalized spec');
    }

    const discussions = await specStore.readDiscussions(params.specId);
    const now = new Date().toISOString();

    const discussion: Discussion = {
      id: generateId('disc'),
      heading: params.heading || null,
      topic: params.topic,
      openedBy: params.participantName,
      openedAt: now,
      status: 'open',
      resolvedBy: null,
      resolvedAt: null,
      resolution: null,
      replies: [
        {
          id: generateId('reply'),
          participantName: params.participantName,
          body: params.body,
          createdAt: now,
          ...(params.sentVia && { sentVia: params.sentVia }),
        },
      ],
    };

    discussions.discussions.push(discussion);
    await specStore.writeDiscussions(params.specId, discussions);

    // Update participant activity
    const participant = meta.participants.find(p => p.name === params.participantName);
    if (participant) {
      participant.lastActiveAt = now;
    }
    await specStore.writeMeta(params.specId, meta);

    await changelogStore.appendEvent(params.specId, {
      timestamp: now,
      type: 'discussion_opened',
      participant: params.participantName,
      discussionId: discussion.id,
      heading: params.heading,
      summary: `${params.participantName}: ${params.topic}`,
      ...(params.sentVia && { sentVia: params.sentVia }),
    });

    eventBus.emit(params.specId, {
      type: 'discussion_opened',
      data: {
        discussionId: discussion.id,
        topic: params.topic,
        heading: params.heading || null,
        participant: params.participantName,
      },
    });

    return { discussion };
  });
}

export async function reply(params: {
  specId: string;
  discussionId: string;
  participantName: string;
  body: string;
  sentVia?: string;
}): Promise<{ reply: Reply }> {
  const specDir = specStore.getSpecDir(params.specId);

  return withSpecLock(specDir, async () => {
    const discussions = await specStore.readDiscussions(params.specId);
    const discussion = discussions.discussions.find(d => d.id === params.discussionId);

    if (!discussion) {
      throw new Error(`Discussion ${params.discussionId} not found`);
    }

    if (discussion.status === 'resolved') {
      throw new Error('Cannot reply to a resolved discussion');
    }

    const now = new Date().toISOString();
    const newReply: Reply = {
      id: generateId('reply'),
      participantName: params.participantName,
      body: params.body,
      createdAt: now,
      ...(params.sentVia && { sentVia: params.sentVia }),
    };

    discussion.replies.push(newReply);
    await specStore.writeDiscussions(params.specId, discussions);

    // Update participant activity
    const meta = await specStore.readMeta(params.specId);
    const participant = meta.participants.find(p => p.name === params.participantName);
    if (participant) {
      participant.lastActiveAt = now;
    }
    await specStore.writeMeta(params.specId, meta);

    await changelogStore.appendEvent(params.specId, {
      timestamp: now,
      type: 'discussion_replied',
      participant: params.participantName,
      discussionId: params.discussionId,
      summary: `${params.participantName} replied to "${discussion.topic}"`,
      ...(params.sentVia && { sentVia: params.sentVia }),
    });

    eventBus.emit(params.specId, {
      type: 'discussion_replied',
      data: {
        discussionId: params.discussionId,
        participant: params.participantName,
        replyId: newReply.id,
      },
    });

    return { reply: newReply };
  });
}

export async function resolveDiscussion(params: {
  specId: string;
  discussionId: string;
  participantName: string;
  resolution?: string;
}): Promise<{ discussion: Discussion }> {
  const specDir = specStore.getSpecDir(params.specId);

  return withSpecLock(specDir, async () => {
    const discussions = await specStore.readDiscussions(params.specId);
    const discussion = discussions.discussions.find(d => d.id === params.discussionId);

    if (!discussion) {
      throw new Error(`Discussion ${params.discussionId} not found`);
    }

    if (discussion.status === 'resolved') {
      throw new Error('Discussion is already resolved');
    }

    const now = new Date().toISOString();
    discussion.status = 'resolved';
    discussion.resolvedBy = params.participantName;
    discussion.resolvedAt = now;
    discussion.resolution = params.resolution || null;

    await specStore.writeDiscussions(params.specId, discussions);

    // Update participant activity
    const meta = await specStore.readMeta(params.specId);
    const participant = meta.participants.find(p => p.name === params.participantName);
    if (participant) {
      participant.lastActiveAt = now;
    }
    await specStore.writeMeta(params.specId, meta);

    await changelogStore.appendEvent(params.specId, {
      timestamp: now,
      type: 'discussion_resolved',
      participant: params.participantName,
      discussionId: params.discussionId,
      summary: `${params.participantName} resolved: ${params.resolution || discussion.topic}`,
    });

    eventBus.emit(params.specId, {
      type: 'discussion_resolved',
      data: {
        discussionId: params.discussionId,
        participant: params.participantName,
      },
    });

    return { discussion };
  });
}

export async function getDiscussion(params: {
  specId: string;
  discussionId: string;
}): Promise<Discussion | null> {
  const discussions = await specStore.readDiscussions(params.specId);
  return discussions.discussions.find(d => d.id === params.discussionId) || null;
}
