# Agent Note: Request-scoped KINF progress

Status: implemented

English | [中文](2026-12-16-kinf-request-progress.zh.md)

## Problem

A model switch can take longer than generation. During that interval an open provider stream has no response ID yet. Concurrent Sessions can use the same model through one LiteLLM account. The queue can prioritize a tool return, so arrival order cannot establish a Session’s position.

## Decision

For eligible KINF Chat requests the pi-ai adapter creates an opaque request ID before the first response and passes it through LiteLLM. A [separate prompt scope](../../../../docs/deepseek-llm-api-wire-extensions.md#kinf-chat-completions) can link consecutive prompts for the same Session, endpoint and model. It cannot identify one queued attempt. The adapter binds the Session to the request for the stream’s lifetime.

The paired loopback observer supplies scheduler phases and aggregates. The Host checks the binding, time, instance, node and requested model. LiveShare restricts progress reads to the owner. Cancelling a viewer’s read leaves the provider stream running.

## Alternatives considered

**Infer position from queue length.** The current request could be absent, running, or reordered behind a continuation. Only the managed scheduler sees the effective order.

**Write a status message into conversation history.** A stale position would survive replay and could spend input tokens. A transient running row keeps the estimate separate from model content.

## Consequences

Without an authoritative match the UI has no queue rank. A reference sample is specific to its deployment and workload. A delivered response can still carry verified timing counters after the live binding ends. The [provider tests](../../../../packages/llm/llm-pi-ai/tests/kinf-resident-chat.spec.ts) hold an HTTP response open and check pre-output correlation, isolation and cancellation.
