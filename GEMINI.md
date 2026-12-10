# Gemini CLI planning and review

Use Gemini CLI for planning before substantive implementation and for review before handoff. Run it from the repository root.

## Project rules

- Read `AGENTS.md` first. It is the authoritative project policy.
- Read the relevant sections of `README.md` and task-specific guidance before changing code.
- Preserve unrelated changes and existing functionality.
- Inspect the current code and configuration before proposing or making changes.
- Keep Payload access control, hook transaction handling, generated types, and admin import maps in mind when they apply.
- Keep secrets, `.env` contents, credentials, and raw production data out of prompts and supplied context.

## Setup

Use the official Gemini CLI. If it is not installed, follow the [official installation guide](https://geminicli.com/docs/get-started/installation/). Keep credentials outside this repository and use the user's existing CLI authentication where available.

Start Gemini from the repository root so it can read `AGENTS.md`, `GEMINI.md`, and relevant project files. Use the user-wide model default unless the user requests a different model. Do not add a project model override without direction.

## Cost and run limits

- Treat Gemini runs as paid resource use. Prepare focused context and finish local validation before each required review.
- Keep planning and review runs deliberate. Combine related changes into one review request and reuse completed findings instead of starting duplicate reviews.
- Repeat a review only after material fixes, an incomplete review, or an explicit user request.
- Do not change spending limits, models, or thinking levels without user direction.
- If Gemini reports a spending-cap limit, stop automatic retries and report the blocker.

## Planning

Before substantive implementation, ask Gemini for a plan:

```sh
gemini --approval-mode=plan --prompt 'Plan this task: <task>. Read AGENTS.md, the relevant README guidance, and the affected code. Return affected files, implementation steps, access-control risks, and focused validation. Do not implement changes.'
```

Replace `<task>` with the actual requirements and constraints. Point Gemini to relevant reference files and expected behavior. Check its plan against the code and resolve material gaps before editing. Do not launch another Gemini process from inside a Gemini session; use `/plan <task>` instead.

## Review

After implementation and focused validation, ask Gemini to review the task changes:

```sh
gemini --approval-mode=plan --prompt 'Review this task: <task>. Review only these changed files: <paths>. Validation results: <validation>. Read AGENTS.md and the supplied staged and unstaged diffs for those paths. Read listed untracked files directly. Inspect surrounding code or direct callers only to verify a concrete potential issue. Report actionable bugs, regressions, access-control issues, and missing validation caused by these changes. Include severity, file, line, and reasoning. Do not edit files. State explicitly if there are no findings, and list inspection limits.'
```

Replace `<task>`, `<paths>`, and `<validation>` with the task requirements, changed files, and completed checks. Supply sanitized diffs for the listed paths, since plan mode may deny Git inspection. Exclude secrets and unrelated changes. For committed changes, provide the exact base and head revisions and limit the diff to the task files. For generated files, include the relevant schema or component changes and corresponding generated diff sections.

Check each finding against the code. Fix confirmed problems within scope, run relevant validation, and request another focused review after material fixes. Treat Gemini output as advice, not proof. Report unresolved findings and validation limits at handoff.

## Execution and validation

- Use `--approval-mode=plan` for headless planning and review. Do not use `--yolo` or auto-edit mode for those tasks.
- Run application commands from the repository root unless the relevant package or task guide specifies another directory.
- Follow `AGENTS.md` and task-specific validation instructions. For Payload schema changes, run `pnpm generate:types`; after adding or changing admin components, run `pnpm generate:importmap`. TypeScript validation uses `tsc --noEmit`.
- Run focused linting or tests when the task calls for them, and report commands that could not run and why.

## References

- [Gemini CLI installation](https://geminicli.com/docs/get-started/installation/)
- [Gemini CLI authentication](https://geminicli.com/docs/get-started/authentication/)
- [Gemini CLI plan mode](https://geminicli.com/docs/cli/plan-mode/)
- [Gemini CLI configuration](https://geminicli.com/docs/reference/configuration/)
