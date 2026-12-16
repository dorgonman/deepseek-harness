---
kind: upgrade-guide
description: "KINF Chat uses two new failure codes that stop default retries after a tool argument rejection or interrupted output."
---

# KINF Chat reports rejected tool arguments and interrupted output

English | [中文](guide.zh.md)

## Change

Session consumers on `kinf-litellm` could previously see `SERVER` or `TRANSPORT` and retry an attempt that had already produced output. A matching native receipt for a delivered tool argument rejection now yields `KINF_TOOL_ARGUMENTS_REJECTED`. A provider error after partial output without that confirmation yields `KINF_RESPONSE_INTERRUPTED`. An error before any output without a matching receipt retains its original code.

## Migration

1. If you handle `failure.code`, recognize both new values. Treat interrupted output as incomplete. Never run rejected tool calls.
2. Check your provider's `retryPolicy` in `cordis.yml`. The default policy stops on both codes. An explicit `always` policy or custom `retryableCodes` can still repeat a request.
3. Check the affected Session's attempt and terminal error for the same code. Inspect any prior tool results before submitting a new request.
