# Lenzora Visual Regression Check (`lenzora/action`)

Official composite GitHub Action for [Lenzora](https://lenzora.app) — run deterministic cloud visual + DOM causal regression checks against live staging or PR preview URLs with zero CI browser installs.

## Quickstart (`pull_request` or `deployment_status`)

```yaml
name: Lenzora Visual Regression Check

on:
  pull_request:

jobs:
  visual-check:
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write
    steps:
      - uses: lenzora/action@v1
        with:
          api-token: ${{ secrets.LENZORA_API_TOKEN }}
          organization-id: ${{ vars.LENZORA_ORG_ID }}
          project-id: ${{ vars.LENZORA_PROJECT_ID }}
          target-url: https://staging.example.com
          viewport: '1280x800'
          fail-on-regression: 'true'
```

### Preview URLs (`deployment_status`)

```yaml
name: Lenzora PR Preview Check

on:
  deployment_status:

jobs:
  visual-check:
    if: github.event.deployment_status.state == 'success'
    runs-on: ubuntu-latest
    permissions:
      pull-requests: write
    steps:
      - uses: lenzora/action@v1
        with:
          api-token: ${{ secrets.LENZORA_API_TOKEN }}
          organization-id: ${{ vars.LENZORA_ORG_ID }}
          project-id: ${{ vars.LENZORA_PROJECT_ID }}
          mode: single-url
          target-url: ${{ github.event.deployment_status.environment_url }}
          fail-on-regression: 'true'
```

## Key Inputs

| Input | Required | Default | Description |
| --- | --- | --- | --- |
| `api-token` | Yes | — | Scoped Lenzora API token (`LENZORA_API_TOKEN` secret) |
| `organization-id` | Yes | — | Lenzora organization ID |
| `project-id` | Yes | — | Lenzora project ID |
| `mode` | No | `single-url` | `single-url` or `multi-page` |
| `target-url` | No | `''` | Preview/staging URL (when `mode: single-url`) |
| `target-base-origin` | No | `''` | Candidate origin (when `mode: multi-page`) |
| `viewport` | No | `1280x800` | Viewport dimensions (`WIDTHxHEIGHT`) |
| `wp-cache-bypass` | No | `'false'` | Append `?nocache=1` for WordPress/WooCommerce |
| `fail-on-regression` | No | `'true'` | Fail step when regressions are detected |
| `create-baseline-if-missing` | No | `'true'` | Create baseline on first capture |
| `timeout-seconds` | No | `'300'` | Wait timeout (`30`–`900`) |
| `comment-on-pr` | No | `'true'` | Upsert a single PR summary comment |

## Outputs

`verification-id`, `snapshot-id`, `comparison-id`, `verdict`, `status`, `diff-percentage`, `change-count`, `workspace-url`.

## Links

- Documentation: https://lenzora.app/docs/integrations/github-app
- CLI & SDK packages: https://github.com/lenzora/packages
- Security: https://lenzora.app/security
- License: MIT (see [LICENSE](LICENSE))
