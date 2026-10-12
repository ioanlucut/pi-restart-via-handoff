# istack-restart-via-handoff

Global Pi extension that replaces the current session only after the installed `handoff` skill creates a readable handoff document.

## Usage

```text
/istack-restart-via-handoff
/istack-restart-via-handoff finish verification and prepare the PR
```

The optional text focuses the handoff on the next session's work. The command must be run while the agent is idle and the `handoff` skill is available.

## Flow

1. Creates a unique UTC-timestamped path under `~/handoffs/<repo-name>/`.
2. Sends a literal `/skill:handoff` request in the current session, including that exact output path.
3. Waits for the handoff turn to settle and verifies that the file contains text.
4. Creates a new Pi session linked to the previous session as its parent.
5. Immediately asks the fresh agent to read the handoff, invoke its suggested skills, and continue the work.

If the handoff turn does not start, the file is missing or empty, or a session guard cancels `/new`, the current session remains active. If the new session opens but its automatic prompt fails, the extension places the continuation request in the editor as a fallback.
