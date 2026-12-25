import { describe, it, expect, vi, afterEach } from 'vitest';
import { eventBus } from '../../src/sse/event-bus.js';

const mockSend = vi.fn().mockResolvedValue({ id: 'mock-id' });

vi.mock('resend', () => {
  const send = vi.fn().mockResolvedValue({ id: 'mock-id' });
  class MockResend {
    emails = { send };
    constructor(_key: string) {}
  }
  return { Resend: MockResend, __mockSend: send };
});

// Get reference to the shared mockSend inside the mock
import * as resendMod from 'resend';
const getMockSend = () => {
  return (resendMod as unknown as { __mockSend: ReturnType<typeof vi.fn> }).__mockSend;
};

import { createSpec, joinSpec } from '../../src/core/spec-lifecycle.js';
import { openDiscussion } from '../../src/core/discussions.js';
import { initNotifications } from '../../src/notifications/email.js';

describe('email notifications', () => {
  afterEach(() => {
    eventBus.removeAllListeners('*');
    getMockSend().mockClear();
  });

  it('does not register listener without API key', () => {
    delete process.env.RESEND_API_KEY;
    // initNotifications checks for key and returns early
    initNotifications();
    // The mock send should not have been called
    expect(getMockSend()).not.toHaveBeenCalled();
  });

  it('registers listener with API key and sends on discussion_opened', async () => {
    process.env.RESEND_API_KEY = 'test-key';
    initNotifications();

    const send = getMockSend();

    // Create spec with two participants who have emails
    const { specId } = await createSpec({
      title: 'Notify Test',
      description: 'test',
      participantName: 'alice',
      email: 'alice@riff.dev',
    });
    await joinSpec({ specId, participantName: 'bob', email: 'bob@riff.dev' });

    // Open discussion (actor is alice)
    await openDiscussion({
      specId,
      participantName: 'alice',
      topic: 'Important topic',
      body: 'This needs discussion',
    });

    // Wait for async listener
    await new Promise(r => setTimeout(r, 200));

    expect(send).toHaveBeenCalled();
    const call = send.mock.calls[0][0];
    expect(call.to).toEqual(['bob@riff.dev']); // alice excluded (she's the actor)
    expect(call.subject).toContain('alice');
    expect(call.subject).toContain('opened a discussion');
    expect(call.subject).toContain('Notify Test');

    delete process.env.RESEND_API_KEY;
  });

  it('does not send email for non-discussion events', async () => {
    process.env.RESEND_API_KEY = 'test-key';
    initNotifications();

    const send = getMockSend();

    // Emit a non-discussion event directly
    eventBus.emit('some-spec', {
      type: 'spec_updated',
      data: { version: 1, participant: 'alice', message: 'update' },
    });

    await new Promise(r => setTimeout(r, 100));
    expect(send).not.toHaveBeenCalled();

    delete process.env.RESEND_API_KEY;
  });

  it('does not send when no recipients have email', async () => {
    process.env.RESEND_API_KEY = 'test-key';
    initNotifications();

    const send = getMockSend();

    // Create spec with no emails
    const { specId } = await createSpec({
      title: 'No Email Test',
      description: 'test',
      participantName: 'alice',
    });
    await joinSpec({ specId, participantName: 'bob' }); // no email

    await openDiscussion({
      specId,
      participantName: 'alice',
      topic: 'Topic',
      body: 'Body',
    });

    await new Promise(r => setTimeout(r, 200));
    expect(send).not.toHaveBeenCalled();

    delete process.env.RESEND_API_KEY;
  });
});

it('distinguishes a rejected email from a provider accepting a spec invitation', async () => {
  const {sendInviteEmail} = await import('../../src/notifications/email.js');
  vi.stubEnv('RESEND_API_KEY','test');
  const args = {specId:'demo',specTitle:'Plan',invitedBy:'Owner',baseUrl:'https://riff.example.com',
    recipients:[{name:'Guest',email:'guest@riff.dev'}]};
  try {
    getMockSend().mockResolvedValueOnce({data:null,error:{name:'validation_error'}});
    expect(await sendInviteEmail(args)).toBe(false);
    getMockSend().mockResolvedValueOnce({data:{id:'accepted'},error:null});
    expect(await sendInviteEmail(args)).toBe(true);
  } finally { vi.unstubAllEnvs(); }
});
