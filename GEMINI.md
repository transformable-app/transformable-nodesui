# Gemini CLI planning and review

Use Gemini CLI for planning before substantive implementation and for review before handoff. Run it from the repository root.

## Project rules

- Read `AGENTS.md` first. It is the authoritative project policy.
- Read the relevant sections of `README.md` and any task-specific guidance before changing code.
- Preserve unrelated changes and existing functionality.
- Inspect the current code and configuration before proposing or making changes.
- Keep Payload access control, hook transaction handling, generated types, and admin import maps in mind when they apply.
- Keep secrets, `.env` contents, credentials, and raw production data out of prompts and supplied context.

## Planning

Before substantive implementation, ask Gemini for a plan:

```sh
gemini --approval-mode=plan --prompt 'Plan this task: <task>. Read AGENTS.md, the relevant README guidance, and the affected code. Return affected files, implementation steps, access-control risks, and focused validation. Do not implement changes.'
```

Replace `<task>` with the actual requirements and constraints. Point Gemini to relevant reference files and expected behavior. Check its plan against the code and resolve material gaps before editing. Do not launch another Gemini process from inside a Gemini session; use `/plan <task>` instead.

## Review

After implementation and focused validation, ask Gemini to review the changes:

```sh
gemini --approval-mode=plan --prompt 'Review the current changes. Read AGENTS.md, git status --short, git diff, and git diff --cached. Inspect relevant untracked files and surrounding code. Report actionable bugs, regressions, access-control issues, and missing validation. Include severity, file, line, and reasoning. Do not edit files. State explicitly if there are no findings.'
```

For committed changes, provide the exact base and head revisions. Check each finding against the code, fix confirmed problems within scope, and request another focused review after material fixes. Treat Gemini output as advice, not proof. Report unresolved findings and validation limits at handoff.

## Execution

- Start Gemini from this repository root so it can read `AGENTS.md`, `GEMINI.md`, and the relevant project files.
- Use `--approval-mode=plan` for headless planning and review. Do not use `--yolo` or auto-edit mode for those tasks.
- Run application commands from the repository root unless the relevant package or task guide specifies another directory.
- Never include `.env` files, tokens, keys, raw auth settings, credential output, or raw database rows in supplied context.

## Validation

Follow `AGENTS.md` and task-specific validation instructions. For Payload schema changes, run `pnpm generate:types`; after adding or changing admin components, run `pnpm generate:importmap`. TypeScript validation uses `tsc --noEmit`. Run focused linting or tests when the task calls for them, and report commands that could not run and why.

## References

- [Gemini CLI installation](https://geminicli.com/docs/get-started/installation/)
- [Gemini CLI authentication](https://geminicli.com/docs/get-started/authentication/)
- [Gemini CLI plan mode](https://geminicli.com/docs/cli/plan-mode/)
- [Gemini CLI configuration](https://geminicli.com/docs/reference/configuration/)
