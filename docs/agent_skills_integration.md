# GitStress for coding agents

`gitstress install` gives your coding agent a skill: a short instruction file that tells it to scan the backend code it changes, check what the scan found against the code, and fix what is real.

```bash
npx gitstress install
```

Run it anywhere inside a project. It writes two files at the top of the repository and nothing else:

| File | Read by |
|---|---|
| `.claude/skills/gitstress/SKILL.md` | Claude Code |
| `.agents/skills/gitstress/SKILL.md` | Codex, Cursor, OpenCode, GitHub Copilot, Gemini CLI |

Start a new agent session afterwards. The agent uses the skill on its own when it changes server code, or when you ask, for example "Check my changes with gitstress". Commit the files to share the skill with your team.

## What the agent does

1. After changing backend code it runs `npx --yes gitstress@0.13 . --changed`.
2. It reads each finding and checks its assumptions. Many findings are true but harmless, such as a slow query on an admin page, and the skill tells the agent to leave those alone and say why.
3. It fixes what is real, runs the scan and your tests again, and reports what it did.

The skill also tells the agent what not to do: never state a user count or a speed-up from a scan, ask before sending load to a service, and never silence a finding to get a clean report.

## `--changed`

```bash
npx gitstress . --changed                  # new since the branch left the default branch
npx gitstress . --changed --base develop   # new compared with another branch, tag or commit
npx gitstress . --changed --fail-on high   # exit 1 when the change adds a high-severity finding
```

Both versions are scanned and the older findings are left out. Committed, staged, unstaged and new files count; files ignored by git do not. Because the whole project is compared, a change can be reported in a file you did not edit: remove an index from a schema and the query that needed it shows up. Renaming a file or moving a line does not count as new.

## Options

| Option | Effect |
|---|---|
| `--agent claude,cursor` | Only the files these agents read (`claude`, `codex`, `cursor`, `opencode`, `copilot`, `gemini`) |
| `--global` | Install in your home folder, for all your projects |
| `--dry-run` | Show what would change and write nothing |
| `--force` | Replace or remove a skill file that was edited |

Run `install` again to update. A file you edited is never replaced or removed without `--force`; the command says so and exits with code 1. `npx gitstress uninstall` removes the files.

The skill follows the [Agent Skills](https://agentskills.io) format, so `npx skills add gitstress/gitstress` works too. Its source is [`skills/gitstress/SKILL.md`](../skills/gitstress/SKILL.md).

## Security

- The agent runs a published npm package through `npx`, limited to the 0.13 series. To pin an exact version, add `gitstress` to your dev dependencies: `npx` then uses that copy.
- A scan reads files and runs `git`. It does not run your code, and it sends nothing anywhere unless you scan a GitHub repository by name, which downloads that repository.
- `install` does not change your agent's permission settings. The agent asks before running the command unless you have allowed it.
