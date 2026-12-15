# AGENTS.md

Guidance for AI coding agents (and the people driving them) working on YOW. Read `README.md` for what YOW does and `CONTRIBUTING.md` for model support, translations and the AI usage policy. This file only covers what is easy to get wrong.

## Hard rule: no Withings code

YOW downloads the original firmware from Withings and patches it locally. Nothing from Withings goes into this repository:

- no firmware images or parts of them,
- no decompiled or disassembled code from firmware or the Withings app,
- no quotes from it in code, comments, tests, issues or PR descriptions.

Describe what you found in your own words (offsets, field names, behaviour), not by pasting it.

## Facts vs. guesses

Reverse engineering produces hypotheses. Label them as such in code comments and PRs ("the firmware appears to…").

"Works" means tested on real hardware. Name the model as read from the device, the firmware version and what you checked (for example: reading arrived with the right person, value and timestamp). Unit tests and emulation back this up but don't replace it.

## Build for every model, switch on only what is verified

- Put model differences in the model definitions (`server/ts/models.ts`, `bridge/src/yow_bridge/models/registry.py`) or a per-model set, not in scattered `if model === "WBS04"` checks.
- Enable a behaviour only for models where someone confirmed it on hardware. Say in the PR what other models would need.
- Keep the server models, the bridge registry and `contracts/bridge/v1/*` in step.

## Reuse, don't copy

- Before adding a constant, conversion, check or message, look for an existing one and use it. Shared logic lives in one place.
- If the same logic already exists in several places, unify it instead of changing each copy.

## Readings API

New data or functions that external clients could use (Home Assistant, apps) go into the Readings API and `contracts/readings/v1/README.md` in the same PR, not in a client-specific path.

## Docs come with the change

A PR that changes setup, behaviour or what users see also updates the docs that describe it, in the same PR: `README.md`, the READMEs next to the code (`server/`, `docker/`, `connectors/`, `bridge/` …), `docs/` and `contracts/`. Search the repository for the old wording (page names, labels, setup steps) so no stale mention stays behind.

## Don't drop fields the scale expects

Scales rebuild their state from what the server sends. A field YOW leaves out may end up as 0 on the scale rather than keeping its old value.

When you touch the person list (`sp.users`) or the session settings (`ind`), compare against a real capture of what Withings sends to that model. Send only fields and values that Withings is known to send. Don't invent or guess values.

## Limits to keep

- At most eight people per scale. Seed people kept from a Withings import count towards the limit.
- Check new local person IDs against every stored person list, not just the current scale.
- Don't change `WEB_APP_VERSION`; it is set at release.

## Before opening a PR

```bash
npm run server:typecheck
npm run worker:typecheck
npm run server:test      # Node 24
npm run bridge:test
```

For firmware changes also run the model's `validate_stock.py` and emulation tests (`firmware/<model>/<version>/test_*.py`). Recipe-generated and compiler-built images must match.

For server changes that touch HTTP handling, also check against the real listener (`npm run server:start`), not only the in-process tests.

New UI text goes into every catalog in `server/ts/i18n.ts` (see `CONTRIBUTING.md`).
