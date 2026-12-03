import { describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import {
  buildHandoffPath,
  handoffArchiveDirectory,
  registerRestartViaHandoff,
} from './index.ts';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

type Command = {
  description: string;
  handler: (args: string, ctx: RestartContext) => Promise<void>;
};

type RestartContext = {
  cwd: string;
  model: { id: string } | undefined;
  isIdle: () => boolean;
  getSystemPromptOptions: () => { skills: Array<{ name: string }> };
  sessionManager: { getSessionFile: () => string | undefined };
  ui: { notify: ReturnType<typeof vi.fn> };
  waitForIdle: ReturnType<typeof vi.fn>;
  newSession: ReturnType<typeof vi.fn>;
};

function createHarness(options: {
  handoffContent?: string;
  idle?: boolean;
  model?: { id: string } | undefined;
  skills?: Array<{ name: string }>;
  outcome?: 'completed' | 'aborted' | 'error';
  abortedAtSettlement?: boolean;
} = {}) {
  const commands = new Map<string, Command>();
  const handlers = new Map<string, Array<(event: Record<string, unknown>) => void>>();
  const emit = (name: string, event: Record<string, unknown> = {}) => {
    for (const handler of handlers.get(name) ?? []) handler(event);
  };
  const replacementSendUserMessage = vi.fn().mockResolvedValue(undefined);
  const pi = {
    on(eventName: string, handler: (event: Record<string, unknown>) => void) {
      const eventHandlers = handlers.get(eventName) ?? [];
      eventHandlers.push(handler);
      handlers.set(eventName, eventHandlers);
    },
    registerCommand(name: string, command: Command) {
      commands.set(name, command);
    },
    sendUserMessage: vi.fn((_message: string) => {
      queueMicrotask(() => {
        emit('agent_start');
      });
    }),
  };
  const ctx: RestartContext = {
    cwd: '/workspace/project',
    model: Object.hasOwn(options, 'model')
      ? options.model
      : { id: 'test-model' },
    isIdle: () => options.idle ?? true,
    getSystemPromptOptions: () => ({
      skills: options.skills ?? [{ name: 'handoff' }],
    }),
    sessionManager: {
      getSessionFile: () => '/sessions/current.jsonl',
    },
    ui: { notify: vi.fn() },
    waitForIdle: vi.fn(async () => {
      emit('agent_before_settle', { outcome: options.outcome ?? 'completed' });
      emit('agent_settled', { aborted: options.abortedAtSettlement ?? false });
    }),
    newSession: vi.fn(async (newSessionOptions) => {
      await newSessionOptions.withSession({
        sendUserMessage: replacementSendUserMessage,
      });
      return { cancelled: false };
    }),
  };
  const prepareHandoffPath = vi
    .fn()
    .mockResolvedValue('/archive/project/2026-09-10T12-00-00-000Z-restart-via-handoff-id.md');
  const readHandoff = vi
    .fn()
    .mockResolvedValue(options.handoffContent ?? '# Handoff\n\nContinue the work.');

  registerRestartViaHandoff(pi as never, {
    prepareHandoffPath,
    readHandoff,
    agentStartTimeoutMs: 100,
  });

  return {
    emit,
    commands,
    ctx,
    pi,
    prepareHandoffPath,
    readHandoff,
    replacementSendUserMessage,
  };
}

describe('/restart-via-handoff', () => {
  it('registers only /restart-via-handoff', () => {
    const { commands } = createHarness();

    expect([...commands.keys()]).toEqual(['restart-via-handoff']);
  });

  it('invokes the handoff skill, waits for completion, and continues in a new session', async () => {
    const {
      commands,
      ctx,
      pi,
      prepareHandoffPath,
      readHandoff,
      replacementSendUserMessage,
    } = createHarness();

    await commands.get('restart-via-handoff')?.handler('finish verification', ctx);

    expect(prepareHandoffPath).toHaveBeenCalledWith('/workspace/project');
    expect(pi.sendUserMessage).toHaveBeenCalledWith(
      expect.stringMatching(/^\/skill:handoff /),
      { expandPromptTemplates: true },
    );
    const handoffRequest = pi.sendUserMessage.mock.calls[0][0];
    expect(handoffRequest).toContain('Focus the next session on: finish verification');
    expect(handoffRequest).toContain(
      '/archive/project/2026-09-10T12-00-00-000Z-restart-via-handoff-id.md',
    );
    expect(ctx.waitForIdle).toHaveBeenCalledOnce();
    expect(readHandoff).toHaveBeenCalledOnce();
    expect(ctx.newSession).toHaveBeenCalledWith(
      expect.objectContaining({ parentSession: '/sessions/current.jsonl' }),
    );
    expect(replacementSendUserMessage).toHaveBeenCalledWith(
      expect.stringContaining('Read the handoff document at'),
    );
    expect(replacementSendUserMessage.mock.calls[0][0]).toContain(
      '/archive/project/2026-09-10T12-00-00-000Z-restart-via-handoff-id.md',
    );
    expect(replacementSendUserMessage.mock.calls[0][0]).toContain(
      'continue the work',
    );
  });

  it.each(['aborted', 'error'] as const)('keeps a partial handoff in the current session after %s', async (outcome) => {
    const { commands, ctx } = createHarness({ outcome, handoffContent: '# Partial handoff' });

    await commands.get('restart-via-handoff')!.handler('', ctx);

    expect(ctx.newSession).not.toHaveBeenCalled();
    expect(ctx.ui.notify).toHaveBeenCalledWith(expect.stringContaining('did not complete'), 'error');
  });

  it('keeps the current session when cancelled after the completed boundary', async () => {
    const { commands, ctx } = createHarness({ abortedAtSettlement: true });
    await commands.get('restart-via-handoff')!.handler('', ctx);
    expect(ctx.newSession).not.toHaveBeenCalled();
  });

  it.each(['prepare', 'start', 'idle', 'read'] as const)('cancels a restart during %s on shutdown', async (stage) => {
    const { commands, ctx, pi, emit, prepareHandoffPath, readHandoff } = createHarness();
    const reached = deferred<void>();
    const pending = deferred<void>();
    if (stage === 'prepare') prepareHandoffPath.mockImplementationOnce(() => { reached.resolve(); return pending.promise.then(() => '/archive/handoff.md'); });
    if (stage === 'start') pi.sendUserMessage.mockImplementationOnce(() => { reached.resolve(); });
    if (stage === 'idle') ctx.waitForIdle.mockImplementationOnce(() => { reached.resolve(); return pending.promise; });
    if (stage === 'read') readHandoff.mockImplementationOnce(() => { reached.resolve(); return pending.promise.then(() => '# Handoff'); });

    const command = commands.get('restart-via-handoff')!.handler('', ctx);
    await reached.promise;
    ctx.ui.notify.mockClear();
    emit('session_shutdown');
    await command;
    pending.resolve();
    emit('agent_start');
    await Promise.resolve();

    expect(ctx.newSession).not.toHaveBeenCalled();
    expect(ctx.ui.notify).not.toHaveBeenCalled();
  });

  it('does not cancel its own new-session shutdown', async () => {
    const { commands, ctx, emit, replacementSendUserMessage } = createHarness();
    ctx.newSession.mockImplementationOnce(async (options) => {
      emit('session_shutdown');
      await options.withSession({ sendUserMessage: replacementSendUserMessage });
      return { cancelled: false };
    });
    await commands.get('restart-via-handoff')!.handler('', ctx);
    expect(replacementSendUserMessage).toHaveBeenCalledOnce();
  });

  it('requires an active model before creating an archive path', async () => {
    const { commands, ctx, pi, prepareHandoffPath } = createHarness({
      model: undefined,
    });

    await commands.get('restart-via-handoff')?.handler('', ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      '/restart-via-handoff requires an active model.',
      'error',
    );
    expect(prepareHandoffPath).not.toHaveBeenCalled();
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
  });

  it('requires the handoff skill before creating an archive path', async () => {
    const { commands, ctx, pi, prepareHandoffPath } = createHarness({
      skills: [],
    });

    await commands.get('restart-via-handoff')?.handler('', ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      '/restart-via-handoff requires the handoff skill. Install it with: npx skills@latest add mattpocock/skills --skill handoff -a pi',
      'error',
    );
    expect(prepareHandoffPath).not.toHaveBeenCalled();
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
  });

  it('rejects invocation while the agent is busy', async () => {
    const { commands, ctx, pi } = createHarness({ idle: false });

    await commands.get('restart-via-handoff')?.handler('', ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      'Wait for the current agent turn to finish, then run /restart-via-handoff again.',
      'warning',
    );
    expect(pi.sendUserMessage).not.toHaveBeenCalled();
  });

  it('keeps the current session when the handoff file is empty', async () => {
    const { commands, ctx } = createHarness({ handoffContent: '   ' });

    await commands.get('restart-via-handoff')?.handler('', ctx);

    expect(ctx.ui.notify).toHaveBeenCalledWith(
      'The handoff file was not created with content; the current session remains active.',
      'error',
    );
    expect(ctx.newSession).not.toHaveBeenCalled();
  });
});

describe('buildHandoffPath', () => {
  it('uses the Git root name, UTC timestamp, and unique id', () => {
    const path = buildHandoffPath({
      cwd: '/workspace/project/packages/app',
      gitRoot: '/workspace/project',
      archiveDirectory: '/home/developer/handoffs',
      now: new Date('2026-09-10T12:34:56.789Z'),
      uniqueId: 'abc-123',
    });

    expect(path).toBe(
      '/home/developer/handoffs/project/2026-09-10T12-34-56-789Z-restart-via-handoff-abc-123.md',
    );
  });
});

describe('handoffArchiveDirectory', () => {
  it('uses PI_HANDOFF_ARCHIVE_DIR when set', () => {
    expect(handoffArchiveDirectory({ PI_HANDOFF_ARCHIVE_DIR: '/archive' })).toBe('/archive');
  });

  it('expands ~ and makes a relative path absolute', () => {
    expect(handoffArchiveDirectory({ PI_HANDOFF_ARCHIVE_DIR: '~/handoffs' }, '/home/me')).toBe('/home/me/handoffs');
    expect(handoffArchiveDirectory({ PI_HANDOFF_ARCHIVE_DIR: 'notes' }, '/home/me')).toBe(join(process.cwd(), 'notes'));
  });

  it('falls back to handoffs/ in the Pi agent directory when unset or blank', () => {
    const fallback = join(getAgentDir(), 'handoffs');
    expect(handoffArchiveDirectory({})).toBe(fallback);
    expect(handoffArchiveDirectory({ PI_HANDOFF_ARCHIVE_DIR: '  ' })).toBe(fallback);
  });
});
