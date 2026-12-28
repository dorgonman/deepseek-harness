---
kind: upgrade-guide
description: "KINF Chat now stops default retries on two failures that previously could trigger another request."
---

# Handle terminal KINF Chat failures

English | [中文](guide.zh.md)

## Change

A Chat Completions request on `kinf-litellm` can now end with two more specific codes. A matching delivered failure receipt for rejected tool arguments produces `KINF_TOOL_ARGUMENTS_REJECTED`. Without that confirmation, a provider or transport failure after a nonempty text, reasoning or tool argument delta can produce `KINF_RESPONSE_INTERRUPTED`. An idle timeout after partial output also interrupts the response. The default retry policy stops on both codes.

## Migration

1. Update handlers of `failure.code` to recognize both values. Treat interrupted output as incomplete and discard rejected tool calls.
2. Check `retryPolicy` on the provider in `cordis.yml`. An explicit `always` policy or a custom `retryableCodes` list can still repeat the request.
3. In a failed Session, compare the attempt with the terminal error. Check for completed tool results before deciding whether to resubmit.
