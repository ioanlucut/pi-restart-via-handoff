# pi-restart-via-handoff

[![test](https://github.com/ioanlucut/pi-restart-via-handoff/actions/workflows/test.yml/badge.svg)](https://github.com/ioanlucut/pi-restart-via-handoff/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Long agent sessions get slow, expensive, and forgetful as the context fills up. Compaction summarizes blindly. `/restart-via-handoff` asks the agent itself to write a handoff document, proves the file exists, then opens a fresh [Pi](https://github.com/earendil-works/pi) session that reads it and keeps working. One command, no copy-paste, and the old session stays intact if anything fails.

```sh
pi install git:github.com/ioanlucut/pi-restart-via-handoff
npx skills@latest add mattpocock/skills -a pi    # provides the `handoff` skill it drives
```

Then `/reload` in Pi.

## Use

```text
/restart-via-handoff
/restart-via-handoff finish verification and open the PR    # focus the next session
```

Run it while the agent is idle.

## How it works

```text
current session                                   new session (parent = current)
───────────────                                   ──────────────────────────────
1. pick a unique path
   <archive>/<repo>/<UTC time>-restart-via-handoff-<uuid>.md
2. send  /skill:handoff <focus> + "save at exactly <path>"
3. wait for that turn to settle as "completed"
4. read <path>; must contain text
5. ctx.newSession({ parentSession }) ───────────▶ 6. "Read <path>, invoke its suggested
                                                      skills, and continue the work."
```

Each step is a gate. The current session stays active, with a message saying why, when:

| Failure | Result |
| --- | --- |
| No model, `handoff` skill missing, or agent busy | refused before anything is written; the skill error prints the install line |
| The handoff turn does not start within 60 s | current session kept |
| The turn ends aborted or with an error | current session kept |
| The file is missing or empty | current session kept |
| A session guard cancels `/new` | current session kept |
| The new session opens but the prompt fails | the continuation prompt is put in the editor to send by hand |
| Pi shuts down mid-restart | the restart is cancelled cleanly |

The new session links to the old one as its parent, so `/tree` and session history still show where the work came from.

## Settings

| Variable | Default | Effect |
| --- | --- | --- |
| `PI_HANDOFF_ARCHIVE_DIR` | `<Pi agent dir>/handoffs` (usually `~/.pi/agent/handoffs`) | Where handoff documents are kept, one folder per repository. |

Handoffs are never overwritten: every file name has a UTC timestamp and a random id.

## Credits

The handoff document itself comes from the `handoff` skill in [mattpocock/skills](https://github.com/mattpocock/skills/tree/abeeaf95660ba9e8b7c753eb38f441ca707a8823/skills/productivity/handoff). This extension adds the automation around it: the fixed path, the checks, and the session switch.

## Develop

```sh
npm ci
npm run typecheck
npm test                                        # unit tests with coverage floors
npm install --global @earendil-works/pi-coding-agent
npm run test:integration                        # loads the extension through Pi's own loader
```

## License

[MIT](LICENSE)
