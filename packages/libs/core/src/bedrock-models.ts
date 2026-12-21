/**
 * Canonical Bedrock model definitions — Single Source of Truth.
 *
 * This file is the ONLY place to add, remove, or modify Bedrock model metadata.
 * It is imported by:
 *   - packages/frontend  (FALLBACK_MODELS)
 *   - packages/agent     (resolveMaxTokens)
 *
 * NOTE: packages/cdk intentionally does NOT import from @moca/core to keep
 * CDK infrastructure free of runtime library dependencies. When adding a model
 * here, also update DEFAULT_CONFIG.bedrockModels in
 * packages/cdk/config/environment-utils.ts.
 */

/**
 * Reasoning (extended thinking) depth selectable in the UI for a
 * reasoning-capable model.
 *
 * `off` means "send no thinking field" — model defaults apply; it does not
 * disable always-on reasoning. `low | high | max` map 1:1 onto the Bedrock Anthropic-native
 * `output_config.effort` level (paired with `thinking: { type: 'adaptive' }`).
 *
 * WHY effort, not budget_tokens: current Anthropic models on Bedrock (Mythos /
 * Opus 4.7+) reject the legacy `thinking: { type: 'enabled', budget_tokens }`
 * shape with a ValidationException — "use thinking.type.adaptive and
 * output_config.effort". Verified live (reasoning-depth.integration.test.ts).
 */
export type ReasoningDepth = 'off' | 'low' | 'high' | 'max';

/** Ordered list of selectable reasoning depths (UI order + runtime validation). */
export const REASONING_DEPTHS = ['off', 'low', 'high', 'max'] as const;

/** Thinking payload type sent for depth `off` (see `offThinkingMode`). */
export type OffThinkingMode = 'between_tools' | 'disabled';

/**
 * Effort levels in increasing order, for per-model capping (see reasoningMaxEffort).
 * Exported as the single source of truth so the frontend's depth-cap UI cannot
 * drift from the runtime clamp in getReasoningConfig.
 */
export const EFFORT_ORDER: readonly Exclude<ReasoningDepth, 'off'>[] = ['low', 'high', 'max'];

export interface BedrockModelDefinition {
  /** Full model ID including cross-region inference profile prefix */
  readonly id: string;
  /** Display name shown in the UI model selector */
  readonly name: string;
  /** Provider */
  readonly provider: 'Anthropic' | 'Amazon' | 'Qwen' | 'OpenAI';
  /**
   * Maximum output tokens supported by this model.
   * Sources: Anthropic docs 2026-04, AWS docs.
   */
  readonly maxOutputTokens: number;
  /**
   * Whether this model supports Bedrock extended thinking / reasoning.
   * Only reasoning-capable models surface the depth selector in the UI and
   * accept a `thinking` request field. Omit (falsy) for models that don't.
   */
  readonly reasoningCapable?: boolean;
  /** Omitting effort does not disable reasoning; the model uses its default. */
  readonly reasoningAlwaysOn?: boolean;
  /**
   * Thinking payload sent for depth `off` on a model whose default (no thinking
   * field) is thinking ON. `'between_tools'` turns off up-front thinking while
   * keeping the short progress notes the model writes between tool calls, for
   * models that reject `thinking.type: 'disabled'` (Sonnet 5.5). `'disabled'`
   * turns thinking fully off (Haiku 5.5). Omit to send no thinking field for
   * `off`.
   */
  readonly offThinkingMode?: OffThinkingMode;
  /**
   * Drop reasoning blocks from completed prior turns before each invocation.
   * Set for models whose thinking blocks are bound to the request prefix
   * (system / tools / earlier messages): replaying one after the prefix changed
   * is rejected with a 400. See ReasoningHistoryStripHook in packages/agent.
   */
  readonly stripPriorReasoning?: boolean;
  /**
   * Highest selectable depth for this model. Only meaningful when
   * `reasoningCapable`. Defaults to `'max'` when omitted. Set to `'high'` for
   * non-Opus models (e.g. Sonnet 4.6) because Bedrock rejects
   * `output_config.effort: 'max'` on those — `max` is Opus-tier only. The UI
   * hides depths above this cap and the runtime clamps to it.
   */
  readonly reasoningMaxEffort?: Exclude<ReasoningDepth, 'off'>;
  /**
   * Where the effort level is sent. Omit for the Anthropic-native
   * `additionalModelRequestFields` shape (`thinking` + `output_config.effort`).
   * `'converse'` sends the Converse API's own top-level `outputConfig.effort`
   * instead — for models that silently ignore the Anthropic fields (Ergo).
   */
  readonly reasoningFormat?: ReasoningFormat;
  /**
   * The model rejects image content blocks everywhere, including inside a
   * `toolResult` (ValidationException), even though its provider's other
   * models accept them. See {@link supportsToolResultImages}.
   */
  readonly textOnly?: boolean;
  /**
   * Optional invocation-region override.
   *
   * Most models are invoked in the deployment's BEDROCK_REGION. But some must be
   * invoked in a specific region — an In-Region-only model not yet rolled out
   * everywhere (despite what the AWS docs list), or a model whose account-level
   * prerequisite (e.g. Bedrock Data Retention mode) is only enabled in certain
   * regions. When set, createBedrockModel() routes this model's Bedrock calls to
   * this region regardless of BEDROCK_REGION.
   *
   * IAM: the foundation-model ARN is region-wildcarded
   * (arn:aws:bedrock:*::foundation-model/…), but a cross-region inference profile
   * (global.*, us.*, …) ALSO needs an inference-profile ARN, which is
   * region-scoped. CDK's deriveBedrockIamResources() therefore scopes that ARN to
   * THIS region (not the deployment region) so the pinned-region invocation is
   * authorized. For that to work the matching CDK config entry
   * (DEFAULT_CONFIG.bedrockModels in packages/cdk/config/environment-utils.ts)
   * MUST carry the same `region` value — the two lists are synced by hand because
   * CDK does not import @moca/core.
   *
   * Omit for models available in the deployment region (the common case).
   */
  readonly region?: string;
  /**
   * Which Bedrock endpoint this model is invoked through, when it is NOT the
   * default Converse API. This is a *transport* choice — endpoint URL + SDK
   * client + IAM service — independent of the model's vendor. Two non-Converse
   * endpoints exist on Bedrock (both verified live):
   *
   *   - `'bedrock-openai'` — the OpenAI-compatible surface on the standard
   *     Bedrock runtime host: `https://bedrock-runtime.{region}.amazonaws.com/openai/v1`.
   *     Uses the OpenAI **Chat Completions** API. IAM: standard
   *     `bedrock:InvokeModel*` (foundation-model ARN) + `bedrock:CallWithBearerToken`.
   *     Today: gpt-oss.
   *   - `'mantle'` — the Bedrock Mantle host:
   *     `https://bedrock-mantle.{region}.api.aws/openai/v1`. Uses the OpenAI
   *     **Responses** API. IAM: the SEPARATE `bedrock-mantle:` service
   *     (`CreateInference`/`Get*`/`List*` on `project/*` + `CallWithBearerToken`).
   *     Today: gpt-5.x. Mantle also hosts many non-OpenAI vendors (Anthropic,
   *     Google, Mistral, xAI, ZhipuAI, …), so this value is intentionally NOT
   *     named after OpenAI — any Mantle-hosted model uses `'mantle'`.
   *
   * When set, packages/agent's createBedrockModel() builds a Strands
   * `OpenAIModel` (baseURL + api mode derived from this endpoint, authenticated
   * with a locally-minted Bedrock bearer token) instead of a Converse-API
   * `BedrockModel`. Routing keys off this field rather than string-matching the
   * model id, so the transport decision lives in the SSoT.
   *
   * Omit for Converse-API models (the common case).
   */
  readonly endpoint?: BedrockEndpoint;
}

/**
 * Non-Converse Bedrock endpoints (transports). See
 * {@link BedrockModelDefinition.endpoint}. Omitting the field means the default
 * Converse API.
 */
export type BedrockEndpoint = 'bedrock-openai' | 'mantle';

/** See {@link BedrockModelDefinition.reasoningFormat}. */
export type ReasoningFormat = 'converse';

/**
 * The canonical list of available Bedrock models.
 *
 * Ordering: preferred/newest models first (affects default selection in UI).
 *
 * When adding a model, also update:
 *   - packages/cdk/config/environment-utils.ts  DEFAULT_CONFIG.bedrockModels
 *     (mirror id/name/provider AND `region` if the model pins one — the region
 *     pin drives CDK's inference-profile IAM ARN, so an out-of-sync CDK entry
 *     causes AccessDenied at invocation time).
 */
export const BEDROCK_MODEL_DEFINITIONS = [
  {
    // Default model. GA on Bedrock 2026-07-23. 1M context window, 128k max
    // output. Standard bedrock-runtime Converse/ConverseStream path — no
    // special account prerequisites (unlike Fable 5's data-share requirement),
    // so it works out of the box in every region.
    // Adaptive thinking ON by default; Opus-tier → effort: 'max' is supported.
    // Source: AWS Bedrock model card, 2026-07-23.
    id: 'global.anthropic.claude-opus-5',
    name: 'Claude Opus 5',
    provider: 'Anthropic',
    maxOutputTokens: 128000, // 128k (AWS Bedrock model card, 2026-07-23)
    reasoningCapable: true, // adaptive thinking + output_config.effort; max OK (Opus-tier)
  },
  {
    // Keep opt-in: thinking cannot be disabled; omitted effort uses medium.
    // Global profile verified ACTIVE in ap-northeast-1. Model-specific data
    // retention/access prerequisites must be confirmed before production use.
    id: 'global.anthropic.claude-opus-5-5',
    name: 'Claude Opus 5.5',
    provider: 'Anthropic',
    maxOutputTokens: 128000,
    reasoningCapable: true,
    reasoningAlwaysOn: true,
  },
  {
    // GA on Bedrock 2026-12-21. 1M context window, 128k max output. Global and
    // US Geo profiles only (no In-Region profile; no JP/APAC Geo — Tokyo via
    // Global). Standard bedrock-runtime Converse/ConverseStream path, no
    // endpoint override.
    //
    // ⚠️ Data retention: Covered Model — requires Bedrock Data Retention mode
    // `aws_review` in the invocation region before invoking. Without it every
    // request fails with:
    //   ValidationException: data retention mode 'default' is not available for this model
    // This is an account/region-level Bedrock setting, not a per-request field.
    // See README and packages/cdk/config/environment-utils.ts for setup steps.
    //
    // Adaptive thinking is always on and cannot be disabled. Depth `off` sends
    // no thinking field (model runs at default medium effort); no offThinkingMode.
    // Effort levels: low / medium / high / xhigh / max. Moca's selectable
    // REASONING_DEPTHS are off/low/high/max; medium and xhigh remain inaccessible
    // from the UI (same gap as Opus 5.5 — follow-up #239).
    //
    // Thinking blocks are prefix-bound to the model + conversation prefix
    // (system prompt + tools + earlier messages). Moca's system prompt changes
    // every request (<current_time> + memories), so prior reasoning blocks must
    // be dropped before each invocation (stripPriorReasoning).
    //
    // Sampling: temperature must be 1.0 or top_p 0.99 or both unset; top_k
    // unsupported. Do NOT add to VISION_MODELS (image-to-text uses temp 0.1).
    // tool_choice: auto/none only (any/tool rejected).
    //
    // `in.` India Geo profile exists on Sonnet 5.6 but NOT on Opus 5.6.
    // Source: AWS Bedrock model card (2026-12-21).
    id: 'global.anthropic.claude-opus-5-6',
    name: 'Claude Opus 5.6',
    provider: 'Anthropic',
    maxOutputTokens: 128000,
    reasoningCapable: true,
    reasoningAlwaysOn: true,
    stripPriorReasoning: true,
  },
  {
    // No account-level prerequisite (unlike Fable 5's data retention
    // requirement), so it works out of the box in every region.
    id: 'global.anthropic.claude-opus-4-8',
    name: 'Claude Opus 4.8',
    provider: 'Anthropic',
    maxOutputTokens: 128000, // 128k (AWS Bedrock model card, 2026-05-28)
    reasoningCapable: true, // adaptive thinking + output_config.effort; max OK (Opus-tier)
  },
  {
    // GA on Bedrock 2026-11-09 (AWS ML blog: "Introducing Claude Fable 5.2 on
    // AWS"). Successor to Fable 5.1 — same Mythos-class family, 1M context,
    // 128k max output. Standard bedrock-runtime Converse/ConverseStream path, so
    // no `endpoint` override. Global profile verified ACTIVE via
    // `aws bedrock get-inference-profile` in ap-northeast-1 / us-east-1.
    //
    // ⚠️ Data retention: Covered Model, like Fable 5.1 — it can ONLY be invoked
    // when the account's Bedrock Data Retention mode is `aws_review` in the
    // invocation region. No region pin in this OSS default (invoked in the
    // deploy region); override `bedrockModels` in environments.ts to pin one.
    //
    // Adaptive thinking is always on (default effort: high) and
    // `thinking.type: 'disabled'` is rejected with a 400, so there is no
    // offThinkingMode: depth `off` sends no thinking field (model default).
    //
    // Thinking blocks are prefix-bound on ALL accounts (on Fable 5.1 only on
    // accounts created on or after 2026-08-31): replaying one after the system
    // prompt, tools or earlier messages change returns a 400. Moca's system
    // prompt changes hourly (<current_time>) and with memories, so prior
    // reasoning is stripped before each invocation (stripPriorReasoning).
    //
    // Non-default temperature / top_p / top_k are rejected — do not add this
    // model to image_to_text VISION_MODELS as-is.
    id: 'global.anthropic.claude-fable-5-2',
    name: 'Claude Fable 5.2',
    provider: 'Anthropic',
    maxOutputTokens: 128000,
    reasoningCapable: true, // max OK (Opus-tier)
    reasoningAlwaysOn: true,
    stripPriorReasoning: true,
  },
  {
    // GA on Bedrock 2026-09-01 (AWS ML blog: "Introducing Claude Fable 5.1 on
    // AWS"). Successor to Fable 5 — same Mythos-class family, stronger on the
    // hardest reasoning / agentic-coding work. Standard bedrock-runtime path:
    // Invoke / Converse / ConverseStream are all supported (the blog documents
    // Messages API + "you can also stay on the Invoke and Converse APIs on
    // bedrock-runtime"), so no `endpoint` override — the Mantle endpoint is only
    // required in AWS GovCloud (US).
    //
    // ⚠️ Data retention: Fable 5.1 is a Covered Model, so it can ONLY be invoked
    // when the account's Bedrock Data Retention mode is `aws_review` in the
    // invocation region (prompts/outputs retained up to 30 days for human safety
    // review within the AWS boundary). Unlike Fable 5 it does NOT require sharing
    // with the model provider (`provider_data_share`). With the default mode the
    // runtime rejects every request with:
    //   ValidationException: data retention mode 'default' is not available for this model
    // This is an account/region setting (Bedrock Data Retention API), not a
    // per-request field, so no code change works around it. EFS-eligible
    // customers can instead run it with zero data retention.
    //
    // Availability: US Geo CRIS (us.) and Global CRIS (global.) inference
    // profiles. We register the Global profile — verified ACTIVE via
    // `aws bedrock get-inference-profile` in ap-northeast-1, and the underlying
    // foundation model is present (responseStreamingSupported: true) in
    // us-east-1 / us-west-2 / ap-northeast-1. No region pin: like Fable 5 it is
    // invoked in the deployment's BEDROCK_REGION, so its inference-profile IAM
    // ARN matches the call. If your deploy region cannot enable `aws_review`,
    // pin it to a region that has it by overriding `bedrockModels` (with a
    // `region`) in environments.ts — environment-specific config kept OUT of
    // this OSS default.
    id: 'global.anthropic.claude-fable-5-1',
    name: 'Claude Fable 5.1',
    provider: 'Anthropic',
    // Mythos-class: adaptive thinking is always ON model-side (the blog's own
    // sample skips a leading thinking block), so responses may carry reasoning
    // blocks even at depth `off` (see EmptyReasoningBlockHook). Opus-tier →
    // effort: 'max' is supported.
    reasoningCapable: true,
    // 128k — same documented Bedrock ceiling as Fable 5 / the other current
    // Anthropic entries (the runtime rejects maxTokens above 128000).
    maxOutputTokens: 128000,
  },
  {
    // First Mythos-class model GA'd on Bedrock (2026-06-09). 1M context window,
    // 128k max output. Inference profile id verified ACTIVE via
    // `aws bedrock get-foundation-model` + a live ConverseCommand (PONG) in
    // us-east-1 / us-west-2.
    //
    // ⚠️ Data retention: Fable 5 (Mythos-class) can ONLY be invoked when the
    // account's Bedrock Data Retention mode is `provider_data_share` in the
    // invocation region. With the default mode the runtime rejects every
    // request — regardless of body — with:
    //   ValidationException: data retention mode 'default' is not available for this model
    // This is an account/region setting (Bedrock Data Retention API), not a
    // per-request field, so no code change works around it.
    //
    // No region pin: Fable 5 is invoked in the deployment's BEDROCK_REGION, so
    // its inference-profile IAM ARN (scoped to the deploy region by
    // deriveBedrockIamResources) matches the call. To use Fable 5, enable
    // provider_data_share in the deployment region (see README). If your
    // deployment region cannot enable it, pin Fable 5 to a region that has it
    // by overriding `bedrockModels` (with a `region`) in environments.ts —
    // that is environment-specific config and is kept OUT of this OSS default.
    id: 'global.anthropic.claude-fable-5',
    name: 'Claude Fable 5',
    provider: 'Anthropic',
    // Mythos-class: adaptive thinking is always ON model-side. Selecting `off`
    // here only stops US from sending an effort hint — the model may still emit
    // reasoning blocks (see EmptyReasoningBlockHook). Still expose effort so a
    // user can request deeper thinking. max OK (Opus-tier).
    reasoningCapable: true,
    // 128k. NOTE: the Bedrock runtime enforces a hard ceiling of exactly
    // 128000 (verified live: maxTokens:131072 → ValidationException "exceeds the
    // model limit of 128000"). The issue's suggested 131072 is wrong — it would
    // make every request fail. Match the documented limit and the other Anthropic
    // entries here.
    maxOutputTokens: 128000, // 128k (verified via live ConverseCommand, 2026-06-09)
  },
  {
    id: 'global.anthropic.claude-opus-4-7',
    name: 'Claude Opus 4.7',
    provider: 'Anthropic',
    maxOutputTokens: 128000, // 128k
    reasoningCapable: true, // max OK (Opus-tier)
  },
  {
    id: 'global.anthropic.claude-opus-4-6-v1',
    name: 'Claude Opus 4.6',
    provider: 'Anthropic',
    maxOutputTokens: 128000, // 128k
    reasoningCapable: true, // max OK (Opus-tier)
  },
  {
    // GA on Bedrock 2026-09-28. 1M context window, 128k max output. Global CRIS
    // only (no Geo profile). Standard bedrock-runtime Converse/ConverseStream
    // path, no endpoint override. Profile verified ACTIVE in ap-northeast-1.
    // Source: AWS Bedrock model card + Anthropic "What's new in Sonnet 5.5".
    //
    // Adaptive thinking is ON by default (default effort: high) and
    // `thinking.type: 'disabled'` is rejected with a 400, so depth `off` maps to
    // `thinking: { type: 'between_tools' }` (no up-front thinking). Text written
    // between tool calls comes back as reasoning blocks; `between_tools` and the
    // `display: 'summarized'` sent at low/high/max keep that text visible.
    //
    // Thinking blocks are prefix-bound: replaying one after the system prompt,
    // tools or earlier messages change returns a 400 on newer accounts. Moca's
    // system prompt changes hourly (<current_time>) and with memories, so prior
    // reasoning is stripped before each invocation (stripPriorReasoning).
    //
    // Unlike Sonnet 5 / 4.6 the model card lists effort up to `max`, so no
    // reasoningMaxEffort cap. Forced tool_choice and non-default temperature are
    // rejected — do not add this model to image_to_text VISION_MODELS as-is.
    id: 'global.anthropic.claude-sonnet-5-5',
    name: 'Claude Sonnet 5.5',
    provider: 'Anthropic',
    maxOutputTokens: 128000,
    reasoningCapable: true,
    reasoningAlwaysOn: true,
    offThinkingMode: 'between_tools',
    stripPriorReasoning: true,
  },
  {
    // GA on Bedrock 2026-12-21. 1M context window, 128k max output. Global and
    // US Geo profiles; also India Geo (in.anthropic.claude-sonnet-5-6) — but the
    // `in.` prefix is NOT covered by PROFILE_PREFIX / INFERENCE_PROFILE_STRIP
    // regexes; register global. only. India data-residency users must fix both
    // regexes and add `in.` to environments.ts overrides (follow-up #239).
    //
    // No data retention prerequisite (unlike Opus 5.6 and the Fable models).
    //
    // Adaptive thinking is always on and cannot be disabled (first Sonnet with
    // this behavior; Sonnet 5.5 supported between_tools for depth off). Depth
    // `off` sends no thinking field (model runs at default medium effort); no
    // offThinkingMode.
    // Effort levels: low / medium / high / xhigh / max. Moca's selectable
    // REASONING_DEPTHS are off/low/high/max; medium and xhigh remain
    // inaccessible from the UI (same gap as Opus 5.6 — follow-up #239).
    //
    // ⚠️ Open: confirm Bedrock accepts effort:'max' for Sonnet 5.6 on live
    // hardware (Sonnet 5.5 accepts it; older Sonnets do not). If rejected, add
    // reasoningMaxEffort:'high'. See PR description.
    //
    // Thinking blocks are prefix-bound: same as Opus 5.6 — stripPriorReasoning.
    // Sampling / tool_choice: same constraints as Opus 5.6. Do not add to
    // VISION_MODELS.
    // Source: AWS Bedrock model card (2026-12-21).
    id: 'global.anthropic.claude-sonnet-5-6',
    name: 'Claude Sonnet 5.6',
    provider: 'Anthropic',
    maxOutputTokens: 128000,
    reasoningCapable: true,
    reasoningAlwaysOn: true,
    stripPriorReasoning: true,
  },
  {
    // GA on Bedrock 2026-06-25. 1M context window, 128k max output (2× Sonnet 4.6).
    // Standard bedrock-runtime Converse/ConverseStream path — no special account
    // prerequisites (unlike Fable 5). Standard service tier only.
    // Source: AWS Bedrock model card, 2026-06-30.
    id: 'global.anthropic.claude-sonnet-5',
    name: 'Claude Sonnet 5',
    provider: 'Anthropic',
    maxOutputTokens: 128000, // 128k (AWS Bedrock model card, 2026-06-25)
    reasoningCapable: true,
    // Bedrock rejects output_config.effort: 'max' on Sonnet (Opus-tier only),
    // so cap the selectable/sent depth at 'high' — same as Sonnet 4.6.
    reasoningMaxEffort: 'high',
  },
  {
    id: 'global.anthropic.claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6',
    provider: 'Anthropic',
    maxOutputTokens: 64000, // 64k (Anthropic docs, 2026-04)
    reasoningCapable: true,
    // Bedrock rejects output_config.effort: 'max' on Sonnet (Opus-tier only),
    // so cap the selectable/sent depth at 'high'.
    reasoningMaxEffort: 'high',
  },
  {
    // GA on Bedrock 2026-10-07. 1M context window, 128k max output. No In-Region
    // endpoint: invoke via the Global or a Geo (us./eu./au./jp.) profile. Global
    // and jp. profiles verified ACTIVE in ap-northeast-1. Standard
    // bedrock-runtime Converse/ConverseStream path, no endpoint override.
    // Source: AWS Bedrock model card + Anthropic "What's new in Haiku 5.5".
    //
    // Adaptive thinking is ON by default (default effort: medium), but unlike
    // Sonnet 5.5 it can be turned off: depth `off` sends
    // `thinking: { type: 'disabled' }`. Disabled is only accepted at effort
    // high or below, so no output_config.effort is sent with it.
    //
    // Thinking blocks are prefix-bound (same as Sonnet 5.5), so prior reasoning
    // is stripped before each invocation (stripPriorReasoning). Non-default
    // temperature / top_p / top_k are rejected — do not add this model to
    // image_to_text VISION_MODELS as-is.
    //
    // JP data residency: override bedrockModels with
    // `jp.anthropic.claude-haiku-5-5` (prefix-insensitive lookup reuses this
    // entry). Outside ap-northeast-1 also pin `region: 'ap-northeast-1'` there.
    id: 'global.anthropic.claude-haiku-5-5',
    name: 'Claude Haiku 5.5',
    provider: 'Anthropic',
    maxOutputTokens: 128000,
    reasoningCapable: true,
    offThinkingMode: 'disabled',
    stripPriorReasoning: true,
  },
  {
    id: 'global.amazon.nova-2-lite-v1:0',
    name: 'Nova Lite 2',
    provider: 'Amazon',
    maxOutputTokens: 5120, // AWS docs
  },
  {
    // GA on Bedrock 2026-12-01. Global CRIS only (no In-Region on-demand);
    // `global.amazon.ergo-1.0` verified ACTIVE in ap-northeast-1, so no region
    // pin. Behaviour below verified live over Converse on 2026-12-02.
    //
    // maxOutputTokens: the runtime ceiling is 131072 (131073 → "exceeds the
    // model limit of 131072"), not the 128000 some write-ups quote.
    //
    // Reasoning is always on. Effort goes in Converse's top-level
    // `outputConfig.effort` (reasoningFormat 'converse'): the Anthropic
    // `additionalModelRequestFields` shape is accepted but silently ignored
    // (even a bogus effort there returns 200), while `outputConfig.effort`
    // changes output length and rejects `none` / unknown values with a 400.
    // Reasoning comes back as signed redactedContent only (no text), and a
    // tampered block is rejected on replay — the memory codec must keep it
    // verbatim. Replay after the system prompt or tools change is accepted, so
    // no stripPriorReasoning.
    //
    // textOnly: an image inside a toolResult is rejected ("doesn't support the
    // image content block"), unlike other Amazon models.
    //
    // Prompt caching is implicit (repeat prefixes report cacheReadInputTokens
    // with no cachePoint). Do not enable SDK cache-point injection for it: a
    // cachePoint in `tools[]` is rejected ("doesn't support the cachePoint field").
    id: 'global.amazon.ergo-1.0',
    name: 'Amazon Ergo 1.0',
    provider: 'Amazon',
    maxOutputTokens: 131072,
    reasoningCapable: true,
    reasoningAlwaysOn: true,
    reasoningFormat: 'converse',
    textOnly: true,
  },
  {
    // In-Region only: Qwen3 has no cross-region inference profile prefix.
    // Note: bare model id with NO -v1:0 version suffix.
    // Note: Bedrock prompt caching is NOT supported for Qwen3 (Anthropic/Nova only).
    // Region pin: as of 2026-05 this model is NOT yet rolled out to the default
    // deployment region (ap-northeast-1) even though the AWS docs list Tokyo.
    // Verified via `aws bedrock get-foundation-model`: present in us-east-1,
    // ValidationException ("provided model identifier is invalid") in ap-northeast-1.
    // Pin invocation to us-east-1 until it ships in the deployment region.
    id: 'qwen.qwen3-coder-next',
    name: 'Qwen3 Coder Next',
    provider: 'Qwen',
    maxOutputTokens: 16384, // 16K — AWS Bedrock model card (qwen3-coder-next, 2026-02)
    region: 'us-east-1',
  },
  {
    // OpenAI GPT-6.2 Astra on Bedrock. GA 2026-11-17. Successor to GPT-6 Astra;
    // same transport: Converse on bedrock-runtime via the Global CRIS profile,
    // no `endpoint` override, no region pin. `global.openai.gpt-6.2-astra` was
    // verified ACTIVE in ap-northeast-1 (`aws bedrock get-inference-profile`,
    // 2026-11-17); foundation model `openai.gpt-6.2-astra` reports
    // INFERENCE_PROFILE-only inference (no in-Region on-demand), TEXT+IMAGE in,
    // TEXT out, streaming supported.
    //
    // maxOutputTokens: the model card was not published at implementation time.
    // 128,000 is the conservative choice — it is the lower of the GPT-6 family
    // ceilings (Astra/Terra 128,000; Sol/Luna 131,072), so it cannot exceed the
    // real limit if that limit is either value. Raise it once the card is live.
    //
    // reasoningCapable: omitted for the same reason as GPT-6 Astra —
    // getReasoningConfig() emits the Anthropic-native thinking shape, which
    // OpenAI models reject over Converse. OpenAI-shaped reasoning is #145/#151.
    //
    // Ultrafast mode: not exposed. It is a latency tier of the same model, not a
    // distinct model id, and Moca has no request field for it.
    //
    // Source: https://aws.amazon.com/about-aws/whats-new/2026/11/openai-gpt-6-2-astra-sol-amazon-bedrock/
    id: 'global.openai.gpt-6.2-astra',
    name: 'GPT-6.2 Astra',
    provider: 'OpenAI',
    maxOutputTokens: 128000, // conservative; model card unpublished as of 2026-11-17
  },
  {
    // OpenAI GPT-6.2 Sol on Bedrock. GA 2026-11-17. Successor to GPT-6 Sol;
    // identical transport and constraints to GPT-6.2 Astra above (Global CRIS
    // `global.openai.gpt-6.2-sol` verified ACTIVE in ap-northeast-1, Converse,
    // no endpoint, no region pin, reasoningCapable omitted).
    //
    // maxOutputTokens: 128,000 — deliberately NOT GPT-6 Sol's 131,072. The card
    // is unpublished; if GPT-6.2 Sol's real ceiling is 128,000, sending 131,072
    // on every request would fail every invocation with ValidationException.
    id: 'global.openai.gpt-6.2-sol',
    name: 'GPT-6.2 Sol',
    provider: 'OpenAI',
    maxOutputTokens: 128000, // conservative; model card unpublished as of 2026-11-17
  },
  {
    // OpenAI GPT-6 Astra on Bedrock. GA 2026-09-08. Unlike the GPT-5.x models
    // below, Astra officially supports the Converse API on bedrock-runtime, so
    // we load it on the STANDARD Converse path (no `endpoint` override) rather
    // than Mantle — same shape as the Anthropic entries. Its Global CRIS profile
    // (global.openai.gpt-6-astra) is available in every region including the
    // default deploy region (ap-northeast-1), so no region pin. bedrock-runtime
    // in-Region inference is NOT supported for this model, so the CRIS profile
    // id is mandatory. No special data-retention requirement (per the model card,
    // unlike Fable's Mythos-class constraint).
    //
    // reasoning: Astra reasons internally, but `reasoningCapable` is deliberately
    // omitted. getReasoningConfig() emits the Anthropic-native
    // `thinking: { type: 'adaptive' } + output_config.effort` shape, which an
    // OpenAI model rejects over Converse — so we do not expose the depth selector
    // or send an effort hint (same treatment as Nova/Qwen). Exposing an
    // OpenAI-shaped effort field over Converse is a follow-up pending live verification.
    id: 'global.openai.gpt-6-astra',
    name: 'GPT-6 Astra',
    provider: 'OpenAI',
    maxOutputTokens: 128000, // 128k (AWS Bedrock model card, 2026-09-08)
  },
  {
    // OpenAI GPT-6 Sol on Bedrock. GA 2026-09-22. Same transport as GPT-6 Astra,
    // NOT the GPT-5.x Mantle path: Converse on bedrock-runtime is supported
    // (verified live in ap-northeast-1 — text + toolUse both returned), so no
    // `endpoint` override. The Global CRIS profile is ACTIVE in the default
    // deploy region (ap-northeast-1), so no region pin; in-Region invocation of
    // the bare `openai.gpt-6-sol` id is rejected ("on-demand throughput isn't
    // supported"), so the global. prefix is mandatory.
    //
    // reasoning: Sol reasons internally with adjustable effort via the OpenAI
    // Responses API, but `reasoningCapable` is deliberately omitted — the same
    // reason as Astra. getReasoningConfig() emits the Anthropic-native
    // `thinking: { type: 'adaptive' } + output_config.effort` shape, which this
    // model rejects over Converse (verified live: unknown_parameter
    // 'output_config'). Exposing an OpenAI-shaped effort field is a follow-up.
    id: 'global.openai.gpt-6-sol',
    name: 'GPT-6 Sol',
    provider: 'OpenAI',
    // 131072 — the limit Bedrock itself reports: maxTokens 131072 succeeds,
    // 200000 fails with "exceeds the model limit of 131072" (verified live).
    maxOutputTokens: 131072,
  },
  {
    // OpenAI GPT-6 Luna on Bedrock. GA 2026-09-22. Cheaper/faster sibling of Sol
    // for high-volume work (summarization, classification, extraction, routing).
    // Identical transport and constraints to GPT-6 Sol above — Converse on
    // bedrock-runtime via the Global CRIS profile, no endpoint, no region pin,
    // reasoningCapable omitted (Anthropic-native thinking shape rejected).
    id: 'global.openai.gpt-6-luna',
    name: 'GPT-6 Luna',
    provider: 'OpenAI',
    maxOutputTokens: 131072, // same 131072 Bedrock ceiling as Sol (verified live)
  },
  {
    // OpenAI GPT-6.1 Terra on Bedrock. GA 2026-10-26. Context window 1,050,000
    // tokens; max output 128,000 tokens (NOT 131,072 — the model card explicitly
    // lists 128,000, same as GPT-6 Astra; GPT-6 Sol/Luna are 131,072). Lifecycle
    // Active, EOL no earlier than 2026-10-27+1y (2027-10-26).
    //
    // Transport: standard bedrock-runtime Converse/ConverseStream path — the
    // model card lists Converse and ConverseStream among supported APIs, so no
    // `endpoint` override (identical to GPT-6 Astra / Sol / Luna). In-Region
    // invocation of the bare `openai.gpt-6.1-terra` id is NOT supported; the
    // Global CRIS profile (`global.openai.gpt-6.1-terra`) is mandatory.
    //
    // Regional availability: Global CRIS available from ap-northeast-1 (Tokyo),
    // ap-northeast-3, most EU/AP regions, US/CA regions. NOT available from
    // me-south-1 and sa-east-1. No region pin — Global CRIS is available in
    // the default deploy region (ap-northeast-1).
    //
    // Converse content: accepts text and image blocks in user messages; does NOT
    // accept document content blocks nor an image block inside a toolResult
    // (ValidationException on Converse). This is a pre-existing limitation
    // shared by GPT-6 Astra / Sol / Luna — Moca has no model-specific guard
    // that strips these block types before the Converse call. In practice the
    // frontend only accepts image file attachments (IMAGE_ATTACHMENT_CONFIG
    // ACCEPTED_TYPES: png/jpeg/webp/gif in packages/frontend/src/types/index.ts),
    // so user-supplied documents never reach the Converse payload. A tool whose
    // output includes an image block inside a toolResult WOULD cause a
    // ValidationException; that pre-existing gap is out of scope for this PR
    // (identical treatment to Astra/Sol/Luna, tracked separately).
    //
    // reasoning: Reasoning Summaries are supported on Converse/ConverseStream
    // via `additionalModelRequestFields.reasoning.summary` (per model card), but
    // `reasoningCapable` is deliberately omitted here. getReasoningConfig()
    // emits the Anthropic-native `thinking: { type: 'adaptive' } +
    // output_config.effort` shape, which this OpenAI model would reject over
    // Converse (same as Astra/Sol/Luna). OpenAI-shaped reasoning effort (PR #151)
    // is a follow-up — once #151 merges, add Terra to its model set.
    //
    // cachePoint: explicit prompt caching is supported via Responses API only
    // (NOT cachePoint on Converse). No special caching config in this entry;
    // implicit caching is handled transparently by Bedrock.
    //
    // Source: AWS Bedrock model card
    // https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-6-1-terra.html
    // (fetched 2026-10-27). Pricing (Global CRIS, ≤272K input):
    // $1.00 in / $5.00 out per 1M tokens.
    id: 'global.openai.gpt-6.1-terra',
    name: 'GPT-6.1 Terra',
    provider: 'OpenAI',
    maxOutputTokens: 128000, // 128k (AWS Bedrock model card, 2026-10-26) — NOT 131072
  },
  {
    // OpenAI GPT-5.5 on Bedrock (Mantle). Invoked via the Bedrock Mantle
    // endpoint (bedrock-mantle.{region}.api.aws/openai/v1) using the Responses
    // API — NOT Converse and NOT Chat Completions (both rejected live). See
    // endpoint='mantle'.
    // Region pin: verified available ONLY in us-east-1 (404 "does not exist" in
    // us-west-2 / ap-northeast-1), so it must be invoked there regardless of
    // BEDROCK_REGION. Bare `openai.` id → foundation-model ARN only.
    id: 'openai.gpt-5.5',
    name: 'GPT-5.5',
    provider: 'OpenAI',
    maxOutputTokens: 128000, // conservative; Mantle accepted max_output_tokens 4096+ live
    region: 'us-east-1',
    endpoint: 'mantle',
  },
  {
    // OpenAI GPT-5.4 on Bedrock (Mantle). Same Responses-API path as GPT-5.5.
    // Available in us-east-1 AND us-west-2 (verified live); pin to us-east-1 to
    // match GPT-5.5 so one Mantle region serves both.
    id: 'openai.gpt-5.4',
    name: 'GPT-5.4',
    provider: 'OpenAI',
    maxOutputTokens: 128000,
    region: 'us-east-1',
    endpoint: 'mantle',
  },
  {
    // OpenAI GPT-5.6 Sol on Bedrock (Mantle). Same Responses-API path as
    // GPT-5.5/5.4. GA on Bedrock 2026-07-13; available in us-east-1 and
    // us-east-2. Pin to us-east-1 to match the existing Mantle region so one
    // region serves all GPT-5.x models. maxOutputTokens mirrors GPT-5.5.
    id: 'openai.gpt-5.6-sol',
    name: 'GPT-5.6 Sol',
    provider: 'OpenAI',
    maxOutputTokens: 128000,
    region: 'us-east-1',
    endpoint: 'mantle',
  },
  {
    // OpenAI GPT-5.6 Terra on Bedrock (Mantle). Available in us-east-1,
    // us-east-2, and us-west-2; pinned to us-east-1 for parity with the other
    // Mantle models.
    id: 'openai.gpt-5.6-terra',
    name: 'GPT-5.6 Terra',
    provider: 'OpenAI',
    maxOutputTokens: 128000,
    region: 'us-east-1',
    endpoint: 'mantle',
  },
  {
    // OpenAI GPT-5.6 Luna on Bedrock (Mantle). Available in us-east-1,
    // us-east-2, and us-west-2; pinned to us-east-1 for parity with the other
    // Mantle models.
    id: 'openai.gpt-5.6-luna',
    name: 'GPT-5.6 Luna',
    provider: 'OpenAI',
    maxOutputTokens: 128000,
    region: 'us-east-1',
    endpoint: 'mantle',
  },
  {
    // OpenAI GPT-OSS (open-weight) on Bedrock. Invoked via the OpenAI-compatible
    // Chat Completions endpoint on the standard runtime host
    // (bedrock-runtime.{region}.amazonaws.com/openai/v1), NOT Converse and NOT
    // the Responses API (rejected live). See endpoint='bedrock-openai'.
    // Bare `openai.` id → no cross-region inference-profile prefix, so a
    // foundation-model ARN only (same IAM shape as qwen.*).
    // No region pin: verified available in ap-northeast-1 (the default deploy
    // region) as well as us-east-1/us-east-2/us-west-2.
    // maxOutputTokens: 131072 accepted live (max_completion_tokens=131072 → 200).
    id: 'openai.gpt-oss-120b-1:0',
    name: 'GPT-OSS 120B',
    provider: 'OpenAI',
    maxOutputTokens: 131072,
    endpoint: 'bedrock-openai',
  },
  {
    // Smaller/faster GPT-OSS variant. Same OpenAI Chat Completions path and
    // region availability as the 120B model above.
    id: 'openai.gpt-oss-20b-1:0',
    name: 'GPT-OSS 20B',
    provider: 'OpenAI',
    maxOutputTokens: 131072,
    endpoint: 'bedrock-openai',
  },
] as const satisfies readonly BedrockModelDefinition[];

/** Strips cross-region inference profile prefixes (global., us., eu., apac., au., jp.) */
const PROFILE_PREFIX = /^(global|us|eu|apac|au|jp)\./;

function stripPrefix(modelId: string): string {
  return modelId.replace(PROFILE_PREFIX, '');
}

/**
 * Single lookup used by every `getXxx(modelId)` accessor below: strips the
 * cross-region inference profile prefix so that e.g. `us.anthropic.claude-…`
 * matches the registry's `global.…` entry. Returns the widened interface type
 * so optional fields (`region`, `reasoningCapable`, …) hidden by the `as const`
 * literal union are readable. The single source of the match rule — every
 * accessor is a one-line projection over its result.
 */
function findModel(modelId: string): BedrockModelDefinition | undefined {
  const stripped = stripPrefix(modelId);
  return BEDROCK_MODEL_DEFINITIONS.find((m) => stripPrefix(m.id) === stripped);
}

/**
 * Lookup the maxOutputTokens for a given modelId, or undefined if not in the
 * registry. Prefix-insensitive (see {@link findModel}).
 */
export function getMaxOutputTokens(modelId: string): number | undefined {
  return findModel(modelId)?.maxOutputTokens;
}

/**
 * Lookup the invocation-region override for a given modelId, if any. Returns
 * undefined when the model has no override (the common case) or is not in the
 * registry — callers should then fall back to the deployment's BEDROCK_REGION.
 */
export function getModelRegion(modelId: string): string | undefined {
  return findModel(modelId)?.region;
}

/**
 * Whether the given model supports extended thinking / reasoning. Returns false
 * for unknown or non-capable models. The UI uses this to decide whether to show
 * the reasoning-depth selector.
 */
export function isReasoningCapable(modelId: string): boolean {
  return findModel(modelId)?.reasoningCapable === true;
}

export function isReasoningAlwaysOn(modelId: string): boolean {
  return findModel(modelId)?.reasoningAlwaysOn === true;
}

/** The thinking mode sent for depth `off`, if the model defines one. */
export function getOffThinkingMode(modelId: string): OffThinkingMode | undefined {
  return findModel(modelId)?.offThinkingMode;
}

/** Whether reasoning blocks from prior turns must be dropped before invoking. */
export function shouldStripPriorReasoning(modelId: string): boolean {
  return findModel(modelId)?.stripPriorReasoning === true;
}

/**
 * Providers whose models accept an image block inside a Converse `toolResult`.
 * Bedrock documents the field as supported by Amazon Nova and Anthropic Claude
 * only (API reference, ToolResultContentBlock.image). The GPT-6 family rejects
 * it with a ValidationException (see the GPT-6.1 Terra entry above).
 */
const TOOL_RESULT_IMAGE_PROVIDERS: ReadonlySet<BedrockModelDefinition['provider']> = new Set([
  'Anthropic',
  'Amazon',
]);

/**
 * Whether a tool may return an image to this model. False for unknown ids, so
 * a model missing from the registry never receives one. Models on a
 * non-Converse endpoint are excluded: image tool results are unverified there.
 */
export function supportsToolResultImages(modelId: string): boolean {
  const model = findModel(modelId);
  return (
    model !== undefined &&
    model.endpoint === undefined &&
    model.textOnly !== true &&
    TOOL_RESULT_IMAGE_PROVIDERS.has(model.provider)
  );
}

/**
 * The non-Converse Bedrock endpoint (transport) for a model, or `undefined` for
 * Converse-API models (the common case) and unknown ids. Prefix-insensitive
 * (see {@link findModel}), though the current non-Converse ids carry no
 * inference-profile prefix.
 *
 * createBedrockModel() keys its BedrockModel-vs-OpenAIModel branch — and the
 * baseURL/api-mode choice — off this.
 */
export function getBedrockEndpoint(modelId: string): BedrockEndpoint | undefined {
  return findModel(modelId)?.endpoint;
}

/**
 * Shape of the Bedrock `additionalModelRequestFields` reasoning config.
 *
 * This `{ thinking: { type: 'adaptive' }, output_config: { effort } }` form is
 * the Anthropic-on-Bedrock native shape for current models (Mythos / Opus 4.7+):
 * the legacy `{ thinking: { type: 'enabled', budget_tokens } }` is rejected with
 * a ValidationException directing callers to adaptive + effort. Verified live
 * (reasoning-depth.integration.test.ts). If Bedrock changes the accepted shape,
 * fix it here and the integration test will confirm.
 */
export interface AdaptiveReasoningRequestConfig {
  readonly thinking: {
    readonly type: 'adaptive';
    /**
     * `summarized` surfaces human-readable reasoning text in the response;
     * the model default is `omitted` (empty thinking text). We opt in so the
     * UI's reasoning panel has content to show. redactedContent is unaffected.
     */
    readonly display: 'summarized';
  };
  readonly output_config: {
    readonly effort: Exclude<ReasoningDepth, 'off'>;
  };
}

/**
 * `between_tools` form sent for depth `off` on models that reject
 * `thinking.type: 'disabled'` (e.g. Sonnet 5.5). It takes no other field:
 * `display`, `budget_tokens` or `block_binding` alongside it returns a 400,
 * and no `output_config.effort` is sent (the model default applies).
 */
export interface BetweenToolsReasoningRequestConfig {
  readonly thinking: {
    readonly type: 'between_tools';
  };
}

/**
 * `disabled` form sent for depth `off` on models whose thinking is on by
 * default but can be turned off (e.g. Haiku 5.5). No `output_config.effort` is
 * sent: Haiku 5.5 rejects `disabled` above effort high, and its default
 * (medium) is below that.
 */
export interface DisabledReasoningRequestConfig {
  readonly thinking: {
    readonly type: 'disabled';
  };
}

/**
 * Converse API top-level `outputConfig` form, for `reasoningFormat: 'converse'`
 * models. Unlike the other variants this is NOT an
 * `additionalModelRequestFields` payload — it is a sibling of `inferenceConfig`
 * on the Converse request.
 */
export interface ConverseEffortReasoningRequestConfig {
  readonly outputConfig: {
    readonly effort: Exclude<ReasoningDepth, 'off'>;
  };
}

/** Payloads sent in the Converse `additionalModelRequestFields`. */
export type AdditionalFieldsReasoningRequestConfig =
  | AdaptiveReasoningRequestConfig
  | BetweenToolsReasoningRequestConfig
  | DisabledReasoningRequestConfig;

export type ReasoningRequestConfig =
  AdditionalFieldsReasoningRequestConfig | ConverseEffortReasoningRequestConfig;

/**
 * Highest selectable reasoning depth for a model (defaults to `'max'`).
 *
 * Returns `undefined` for unknown or non-capable models. The UI uses this to
 * hide depths above the cap (e.g. Sonnet 4.6 tops out at `'high'` because
 * Bedrock rejects `effort: 'max'` on non-Opus models).
 */
export function getMaxReasoningDepth(modelId: string): Exclude<ReasoningDepth, 'off'> | undefined {
  const match = findModel(modelId);
  if (!match?.reasoningCapable) {
    return undefined;
  }
  return match.reasoningMaxEffort ?? 'max';
}

/**
 * Resolve the Bedrock reasoning request config for a model + depth, or
 * `undefined` when no thinking field should be sent (the model default).
 *
 * - unset (`undefined`) or unknown depth → `undefined`. Unset is NOT `off`: on
 *   Haiku 5.5 `off` disables thinking, while unset keeps the model default.
 * - `off` → the model's `offThinkingMode` payload
 *   (`{ thinking: { type: 'between_tools' | 'disabled' } }`), else `undefined`.
 * - low/high/max → adaptive thinking + effort, clamped to the model's
 *   `reasoningMaxEffort` (so e.g. `max` on Sonnet 4.6 is sent as `high`), or
 *   `{ outputConfig: { effort } }` for `reasoningFormat: 'converse'` models.
 *
 * Also `undefined` for unknown or non-reasoning-capable models.
 */
export function getReasoningConfig(
  modelId: string,
  depth: ReasoningDepth | undefined
): ReasoningRequestConfig | undefined {
  // Defend the SSoT helper itself: an unknown depth (e.g. a string that bypassed
  // the type via `as`) must resolve to "no thinking field", not fall through the
  // EFFORT_ORDER.indexOf(-1) clamp and reach Bedrock verbatim → ValidationException.
  if (!isReasoningDepth(depth)) {
    return undefined;
  }
  const match = findModel(modelId);
  if (!match?.reasoningCapable) {
    return undefined;
  }
  if (depth === 'off') {
    switch (match.offThinkingMode) {
      case 'between_tools':
        return { thinking: { type: 'between_tools' } };
      case 'disabled':
        return { thinking: { type: 'disabled' } };
      default:
        return undefined;
    }
  }
  // Clamp to the model's ceiling (Opus → max, Sonnet → high).
  const cap = match.reasoningMaxEffort ?? 'max';
  const effort = EFFORT_ORDER.indexOf(depth) > EFFORT_ORDER.indexOf(cap) ? cap : depth;
  if (match.reasoningFormat === 'converse') {
    return { outputConfig: { effort } };
  }
  return { thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort } };
}

/** Runtime type guard for an externally-supplied reasoning depth value. */
export function isReasoningDepth(value: unknown): value is ReasoningDepth {
  return typeof value === 'string' && (REASONING_DEPTHS as readonly string[]).includes(value);
}

/** Result of {@link normalizeReasoningEffort}. */
export interface NormalizedReasoningEffort {
  /** Depth to request, or `undefined` to send no thinking field (model default). */
  readonly depth: ReasoningDepth | undefined;
  /** A value was supplied but is not a known depth; the caller should warn. */
  readonly invalid: boolean;
}

/**
 * Normalize an externally-supplied reasoning depth (HTTP body, stored trigger).
 *
 * - `undefined` / `null` / `''` → unset (model default).
 * - a known depth, matched case-insensitively (`'OFF'` → `'off'`) → that depth.
 * - anything else (`'medium'`, `'xhigh'`, typos, non-strings) → unset, `invalid`.
 *
 * Invalid values are not clamped to `off`: on Haiku 5.5 `off` disables
 * thinking, so a request for more thinking (`'xhigh'`) would get none.
 */
export function normalizeReasoningEffort(value: unknown): NormalizedReasoningEffort {
  if (value === undefined || value === null || value === '') {
    return { depth: undefined, invalid: false };
  }
  const lowered = typeof value === 'string' ? value.toLowerCase() : value;
  if (isReasoningDepth(lowered)) {
    return { depth: lowered, invalid: false };
  }
  return { depth: undefined, invalid: true };
}

/**
 * Model ids a deployment allows: its comma-separated `BEDROCK_MODEL_IDS`
 * (the same list IAM is scoped to), or every built-in model when unset (local dev).
 */
export function parseAllowedModelIds(configured: string | undefined): string[] {
  const ids = (configured ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter(Boolean);
  return ids.length > 0 ? ids : BEDROCK_MODEL_DEFINITIONS.map((m) => m.id);
}
