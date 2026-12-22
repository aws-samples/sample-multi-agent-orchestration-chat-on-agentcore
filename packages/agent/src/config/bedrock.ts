import type { JSONValue, Model } from '@strands-agents/sdk';
import {
  getMaxOutputTokens,
  getModelRegion,
  getReasoningConfig,
  getBedrockEndpoint,
} from '@moca/core';
import type { ReasoningDepth, ReasoningRequestConfig } from '@moca/core';
import { config } from './index.js';
import { logger } from '../libs/logger/index.js';
import { createBedrockOpenAiModel } from './bedrock-openai-model.js';
import { SignatureAccumulatingBedrockModel } from './signature-accumulating-bedrock-model.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface BedrockModelOptions {
  modelId?: string;
  region?: string;
  /**
   * Explicit maxTokens override.
   * When omitted, getMaxOutputTokens() from @moca/core derives the value from the model ID.
   */
  maxTokens?: number;
  /**
   * Reasoning (extended thinking) depth selected for this request.
   * Resolved against the model registry into a `thinking` request field.
   * Omitted → no thinking field (model default). `off` → the model's
   * `offThinkingMode` payload, or no thinking field. Non-capable → none.
   */
  reasoningEffort?: ReasoningDepth;
}

// ---------------------------------------------------------------------------
// Factory function
// ---------------------------------------------------------------------------

/**
 * Create a Bedrock model with prompt caching auto-managed by the SDK.
 *
 * Forwards `cacheConfig: { strategy: 'auto' }` when `ENABLE_PROMPT_CACHING`
 * is true. The SDK's `'auto'` strategy resolves to its internal Anthropic
 * pattern list (`anthropic` / `claude` substring match) — Anthropic models
 * get cache points injected into `tools[]` and the last user message; other
 * providers (e.g. Nova, Qwen3) get nothing, which is the desired behaviour:
 * Bedrock prompt caching is not supported for those families and they reject
 * (or ignore) `cachePoint` blocks, so the `auto` strategy safely no-ops.
 *
 * Note: the SDK's auto strategy does NOT inject a cachePoint into the
 * `system[]` array — only into `tools[]` and `messages[]`. Long system
 * prompts therefore do not benefit from prompt caching with this approach.
 *
 * Models with a non-Converse endpoint (gpt-oss via bedrock-openai / gpt-5.x via
 * mantle) route to a Strands `OpenAIModel` instead — see
 * {@link createBedrockOpenAiModel}. Both share the `Model` base class, so the
 * returned value is passed to `new Agent({ model })` unchanged.
 */
export const BEDROCK_STREAM_IDLE_TIMEOUT_MS = 10 * 60 * 1000;

export function createBedrockModel(options?: BedrockModelOptions): Model {
  const modelId = options?.modelId || config.BEDROCK_MODEL_ID;
  // Region resolution order:
  //   1. explicit options.region (caller override)
  //   2. the model's own region pin from @moca/core (for In-Region-only models
  //      not yet rolled out to the deployment region, e.g. qwen.qwen3-coder-next)
  //   3. the deployment's BEDROCK_REGION (default for almost every model)
  const region = options?.region || getModelRegion(modelId) || config.BEDROCK_REGION;

  // Some models are invoked over an OpenAI-compatible Bedrock endpoint, not
  // Converse. Route them to the OpenAIModel factory before any Converse-only
  // setup (prompt caching, Anthropic-native thinking) — neither applies. The
  // endpoint (gpt-oss bedrock-openai vs gpt-5.x mantle) comes from the registry.
  const endpoint = getBedrockEndpoint(modelId);
  if (endpoint) {
    return createBedrockOpenAiModel({
      modelId,
      region,
      endpoint,
      maxTokens: options?.maxTokens,
    });
  }

  // Resolve the reasoning depth into a Bedrock `thinking` request field. An
  // omitted depth is NOT coerced to 'off': sub-agents and triggers without a
  // saved depth get the model default, while 'off' on Haiku 5.5 disables
  // thinking. The SDK strips `thinking` when toolChoice forces a tool (Bedrock
  // disallows thinking + forced tool_use), so this is safe with tools.
  const reasoningConfig = getReasoningConfig(modelId, options?.reasoningEffort);

  logger.debug(
    {
      modelId,
      region,
      promptCachingEnabled: config.ENABLE_PROMPT_CACHING,
      reasoningEffort: options?.reasoningEffort ?? 'unset',
      // The effort actually sent (may be clamped below the requested depth, e.g.
      // Sonnet 4.6 'max' → 'high'). undefined when no thinking field is sent.
      reasoningEffortSent: reasoningEffortSent(reasoningConfig),
      thinkingTypeSent:
        reasoningConfig && 'thinking' in reasoningConfig
          ? reasoningConfig.thinking.type
          : undefined,
    },
    'Creating BedrockModel:'
  );

  return new SignatureAccumulatingBedrockModel({
    region,
    modelId,
    // Prefer an explicit override; fall back to the per-model limit from @moca/core.
    maxTokens: options?.maxTokens ?? getMaxOutputTokens(modelId),
    ...(config.ENABLE_PROMPT_CACHING ? { cacheConfig: { strategy: 'auto' as const } } : {}),
    // Converse-native effort (`outputConfig`) is a top-level request field, so it
    // goes through `additionalArgs` (spread into the request); the Anthropic
    // shape goes in `additionalModelRequestFields`. Cast to the SDK's JSONValue:
    // ReasoningRequestConfig is a readonly interface without an index signature,
    // which JSONValue's `{ [key: string]: JSONValue }` wants.
    ...(reasoningConfig && 'outputConfig' in reasoningConfig
      ? { additionalArgs: reasoningConfig as unknown as JSONValue }
      : reasoningConfig
        ? { additionalRequestFields: reasoningConfig as unknown as JSONValue }
        : {}),
    // The SDK's 120 s default is an HTTP/2 *idle* timeout for ConverseStream.
    // Claude buffers a tool's string argument until it is complete, so writing
    // a long file or report through a tool streams nothing for minutes and the
    // stream is cut ("Stream ended without completing a message") on every retry.
    requestTimeout: BEDROCK_STREAM_IDLE_TIMEOUT_MS,
    clientConfig: {
      retryMode: 'adaptive',
      maxAttempts: 5,
    },
  });
}

function reasoningEffortSent(config: ReasoningRequestConfig | undefined): string | undefined {
  if (!config) return undefined;
  if ('outputConfig' in config) return config.outputConfig.effort;
  if ('output_config' in config) return config.output_config.effort;
  return undefined;
}
