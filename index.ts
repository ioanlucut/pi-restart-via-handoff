import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { getAgentDir, type AgentBeforeSettleEvent, type ExtensionAPI } from '@earendil-works/pi-coding-agent';

const COMMAND_NAME = 'restart-via-handoff';
export const ARCHIVE_ENV = 'PI_HANDOFF_ARCHIVE_DIR';
const HANDOFF_SKILL_NAME = 'handoff';
const DEFAULT_AGENT_START_TIMEOUT_MS = 60_000;

type HandoffPathParts = {
  cwd: string;
  gitRoot?: string;
  archiveDirectory: string;
  now: Date;
  uniqueId: string;
};

type RestartViaHandoffDependencies = {
  prepareHandoffPath?: (cwd: string) => Promise<string>;
  readHandoff?: (handoffPath: string) => Promise<string>;
  agentStartTimeoutMs?: number;
};

type AgentStartWaiter = {
  promise: Promise<void>;
  resolve: () => void;
};

function createAgentStartWaiter(): AgentStartWaiter {
  let resolve = () => {};
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

function safePathSegment(value: string): string {
  return value.replaceAll(/[^a-zA-Z0-9._-]/g, '-');
}

export function buildHandoffPath(parts: HandoffPathParts): string {
  const repositoryName = safePathSegment(
    basename(parts.gitRoot ?? parts.cwd) || 'workspace',
  );
  const timestamp = parts.now.toISOString().replaceAll(/[:.]/g, '-');
  const filename = `${timestamp}-restart-via-handoff-${safePathSegment(parts.uniqueId)}.md`;
  return join(parts.archiveDirectory, repositoryName, filename);
}

/** `$PI_HANDOFF_ARCHIVE_DIR` as an absolute path (`~` expanded) when set, else `handoffs/` in Pi's agent directory. */
export function handoffArchiveDirectory(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const configured = env[ARCHIVE_ENV]?.trim();
  if (!configured) return join(getAgentDir(), 'handoffs');
  return resolve(configured.replace(/^~(?=$|[\\/])/, home));
}

async function resolveGitRoot(pi: ExtensionAPI, cwd: string): Promise<string | undefined> {
  const result = await pi.exec('git', ['rev-parse', '--show-toplevel'], {
    cwd,
    timeout: 5_000,
  });
  if (result.code !== 0) return undefined;
  return result.stdout.trim() || undefined;
}

async function prepareDefaultHandoffPath(
  pi: ExtensionAPI,
  cwd: string,
): Promise<string> {
  const handoffPath = buildHandoffPath({
    cwd,
    gitRoot: await resolveGitRoot(pi, cwd),
    archiveDirectory: handoffArchiveDirectory(),
    now: new Date(),
    uniqueId: randomUUID(),
  });
  await mkdir(dirname(handoffPath), { recursive: true });
  return handoffPath;
}

function createHandoffRequest(handoffPath: string, focus: string): string {
  const focusInstruction = focus
    ? `Focus the next session on: ${focus}\n\n`
    : 'Prepare the next session to continue the current work.\n\n';
  return `/skill:${HANDOFF_SKILL_NAME} ${focusInstruction}Save the handoff document at exactly this path:\n${handoffPath}\n\nThe restart command will verify that exact file before creating the new session.`;
}

function createContinuationRequest(handoffPath: string): string {
  return `Read the handoff document at \`${handoffPath}\` and continue the work it describes. Treat it as authoritative context from the previous session, invoke the suggested skills it names, and proceed without asking me to restate the task.`;
}

async function startsBeforeTimeout(
  agentStarted: Promise<void>,
  timeoutMs: number,
): Promise<boolean> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<boolean>((resolve) => {
    timeout = setTimeout(() => resolve(false), timeoutMs);
  });
  const started = agentStarted.then(() => true);
  const result = await Promise.race([started, timedOut]);
  if (timeout) clearTimeout(timeout);
  return result;
}

export function registerRestartViaHandoff(
  pi: ExtensionAPI,
  dependencies: RestartViaHandoffDependencies = {},
): void {
  const prepareHandoffPath =
    dependencies.prepareHandoffPath ??
    ((cwd: string) => prepareDefaultHandoffPath(pi, cwd));
  const readHandoff =
    dependencies.readHandoff ??
    ((handoffPath: string) => readFile(handoffPath, 'utf8'));
  const agentStartTimeoutMs =
    dependencies.agentStartTimeoutMs ?? DEFAULT_AGENT_START_TIMEOUT_MS;

  let restartInProgress = false;
  let resolveAgentStart: (() => void) | undefined;
  let cancelRestart: (() => void) | undefined;
  let handoffOutcome: AgentBeforeSettleEvent['outcome'] | undefined;

  pi.on('agent_start', () => {
    resolveAgentStart?.();
    resolveAgentStart = undefined;
  });

  pi.on('agent_before_settle', (event) => {
    if (restartInProgress) handoffOutcome = event.outcome;
  });
  pi.on('agent_settled', (event) => {
    if (restartInProgress && event.aborted) handoffOutcome = 'aborted';
  });
  pi.on('session_shutdown', () => {
    cancelRestart?.();
    resolveAgentStart?.();
    resolveAgentStart = undefined;
  });

  pi.registerCommand(COMMAND_NAME, {
    description: 'Create a handoff, start a new session, and continue automatically',
    handler: async (args, ctx) => {
      if (restartInProgress || !ctx.isIdle()) {
        ctx.ui.notify(
          'Wait for the current agent turn to finish, then run /restart-via-handoff again.',
          'warning',
        );
        return;
      }
      if (!ctx.model) {
        ctx.ui.notify(
          '/restart-via-handoff requires an active model.',
          'error',
        );
        return;
      }
      const handoffSkillAvailable = ctx
        .getSystemPromptOptions()
        .skills?.some((skill) => skill.name === HANDOFF_SKILL_NAME);
      if (!handoffSkillAvailable) {
        ctx.ui.notify(
          '/restart-via-handoff requires the handoff skill. Install it with: npx skills@latest add mattpocock/skills --skill handoff -a pi',
          'error',
        );
        return;
      }

      restartInProgress = true;
      handoffOutcome = undefined;
      const shutdown = new Error('Restart cancelled because the session shut down.');
      const cancelled = new Promise<never>((_resolve, reject) => {
        cancelRestart = () => reject(shutdown);
      });
      const wait = <T>(work: Promise<T>) => Promise.race([work, cancelled]);
      try {
        const handoffPath = await wait(prepareHandoffPath(ctx.cwd));
        const currentSessionFile = ctx.sessionManager.getSessionFile();
        const agentStartWaiter = createAgentStartWaiter();
        resolveAgentStart = agentStartWaiter.resolve;

        ctx.ui.notify(`Creating handoff at ${handoffPath}…`, 'info');
        pi.sendUserMessage(createHandoffRequest(handoffPath, args.trim()), {
          expandPromptTemplates: true,
        });

        const agentStarted = await wait(startsBeforeTimeout(
          agentStartWaiter.promise,
          agentStartTimeoutMs,
        ));
        if (!agentStarted) {
          resolveAgentStart = undefined;
          ctx.ui.notify(
            'The handoff turn did not start; the current session remains active.',
            'error',
          );
          return;
        }

        await wait(ctx.waitForIdle());
        if (handoffOutcome !== 'completed') {
          ctx.ui.notify(
            'The handoff turn did not complete; the current session remains active.',
            'error',
          );
          return;
        }

        const handoffContent = await wait(readHandoff(handoffPath).catch(() => ''));
        if (!handoffContent.trim()) {
          ctx.ui.notify(
            'The handoff file was not created with content; the current session remains active.',
            'error',
          );
          return;
        }

        const continuationRequest = createContinuationRequest(handoffPath);
        cancelRestart = undefined;
        const newSessionResult = await ctx.newSession({
          ...(currentSessionFile ? { parentSession: currentSessionFile } : {}),
          withSession: async (replacementCtx) => {
            try {
              await replacementCtx.sendUserMessage(continuationRequest);
            } catch (error) {
              replacementCtx.ui.setEditorText(continuationRequest);
              replacementCtx.ui.notify(
                `The new session opened, but automatic continuation failed: ${error instanceof Error ? error.message : String(error)}`,
                'error',
              );
            }
          },
        });

        if (newSessionResult.cancelled) {
          ctx.ui.notify('New session creation was cancelled.', 'info');
        }
      } catch (error) {
        if (error === shutdown) return;
        ctx.ui.notify(
          `Could not restart via handoff: ${error instanceof Error ? error.message : String(error)}`,
          'error',
        );
      } finally {
        cancelRestart = undefined;
        resolveAgentStart = undefined;
        restartInProgress = false;
      }
    },
  });
}

export default function restartViaHandoffExtension(pi: ExtensionAPI): void {
  registerRestartViaHandoff(pi);
}
