# @andreagrandi/pi-kimi-code-usage

Pi extension that shows Kimi Code subscription usage from inside Pi.

It adds `/kimi-usage`, refreshes usage while a Kimi model is active, and emits statusline chips for `@andreagrandi/pi-statusline`:

```text
📊 100% (5h) / 100% (7d)
```

## Install

From GitHub:

```bash
pi install git:github.com/andreagrandi/pi-kimi-code-usage
```

Reload Pi:

```text
/reload
/model kimi-coding/kimi-for-coding
/kimi-usage
```

## Commands

```text
/kimi-usage
/kimi-usage --json
```

## Auth behavior

- Run the command while a Kimi model is active.
- Uses Pi's Kimi provider auth via `kimi-coding` / `kimi-coder`.
- Queries the Kimi Code `/v1/usages` endpoint.
- Shows membership plan plus rolling 5h and weekly remaining percentages when available.

## Credits

This extension was built to mirror the Pi usage workflow popularized by [`@narumitw/pi-codex-usage`](https://www.npmjs.com/package/@narumitw/pi-codex-usage), and uses Kimi provider details from Pi / Kimi Code behavior.

Thank you to those original projects and maintainers. This package is released under the MIT license.
