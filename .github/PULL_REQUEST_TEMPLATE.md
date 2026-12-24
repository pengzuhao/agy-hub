## Summary

<!-- Briefly explain what this PR changes and why. -->

## Type of Change

- [ ] Bug fix
- [ ] New feature / enhancement
- [ ] Documentation / diagrams
- [ ] Refactor / security / test improvement

## Verification

- [ ] `npm run typecheck` passes with zero errors
- [ ] `npm test` (Vitest suite) passes with zero failures
- [ ] `npm run build` succeeds cleanly (TypeScript + MCP App HTML + IDE Bridge VSIX)

## Checklist

- [ ] Loopback-only (`127.0.0.1`) and token redaction (`redactSensitive`) invariants preserved
- [ ] No private home paths, raw tokens, or shell-interpolated commands introduced
- [ ] Model-visible MCP tools remain strictly read-only (`app_*` mutations stay `visibility: ['app']`)
- [ ] Unit tests added or updated in `tests/` using isolated temporary paths
- [ ] Documentation (`README.md`, `README.zh-CN.md`, `docs/architecture.md`) updated if behavior changed
