/**
 * CDK's DEFAULT_BEDROCK_MODELS must mirror @moca/core's BEDROCK_MODEL_DEFINITIONS.
 *
 * The core source is imported by relative path: the published @moca/core is
 * ESM-only and cannot be require()d from this CommonJS package, while the
 * source file has no imports and ts-jest compiles it as-is.
 */
import { BEDROCK_MODEL_DEFINITIONS } from '../../libs/core/src/bedrock-models';
import type { BedrockModelDefinition } from '../../libs/core/src/bedrock-models';
import type { BedrockModelConfig } from './environment-types';
import { DEFAULT_BEDROCK_MODELS, validateBedrockModelsForTest } from './environment-utils';

/** The fields CDK carries: what the UI lists and what IAM is derived from. */
function project(m: BedrockModelConfig | BedrockModelDefinition): BedrockModelConfig {
  return {
    id: m.id,
    name: m.name,
    provider: m.provider,
    ...(m.region !== undefined ? { region: m.region } : {}),
    ...(m.endpoint !== undefined ? { endpoint: m.endpoint } : {}),
  };
}

describe('DEFAULT_BEDROCK_MODELS parity with @moca/core', () => {
  const core = (BEDROCK_MODEL_DEFINITIONS as readonly BedrockModelDefinition[]).map(project);

  it('lists the same models in the same order with the same id/name/provider/region/endpoint', () => {
    expect(DEFAULT_BEDROCK_MODELS.map(project)).toEqual(core);
  });

  it('accepts every core model under the CDK validation rules (e.g. provider set)', () => {
    expect(() => validateBedrockModelsForTest(core)).not.toThrow();
  });
});
