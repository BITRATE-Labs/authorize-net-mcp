# Authorize.Net MCP

## Code quality ratchet

[The PR check](.github/workflows/code-quality.yml) compares authored JavaScript and TypeScript,
including tests, with the merge base. [Repository policy](quality-ratchet.json) sets the file
limit at 1,000 lines, both complexity limits at 15 and duplication at 8 lines and 50 tokens.

Follow the [refactor guide](https://github.com/BASIC-BIT/quality-ratchet/blob/394db0993b260c864603507c87fad991512d2d63/.agents/skills/quality-refactor/SKILL.md)
when a check flags a change. For a file at 1,000 lines or more, split by responsibility and
keep each resulting file below 800 lines. Preserve case names and assertions when sharing
fixtures. Use the [pinned CLI](https://github.com/BASIC-BIT/quality-ratchet/blob/394db0993b260c864603507c87fad991512d2d63/docs/local-use.md)
to run `report-refactors` on committed code or `check` on a local change.
