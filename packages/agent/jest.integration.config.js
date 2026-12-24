/** @type {import('jest').Config} */
export default {
  preset: 'ts-jest/presets/default-esm',
  testEnvironment: 'node',
  extensionsToTreatAsEsm: ['.ts'],
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
  transform: { '^.+\\.tsx?$': ['ts-jest', { useESM: true }] },
  testMatch: [
    '**/tests/developer-auth-identity.integration.test.ts',
    '**/tests/runtime-session-pinning.integration.test.ts',
    '**/__tests__/qwen3-model.integration.test.ts',
    '**/__tests__/openai-model.integration.test.ts',
    '**/__tests__/gpt6-converse.integration.test.ts',
    '**/__tests__/fable5-reasoning.integration.test.ts',
    '**/__tests__/opus56-split-signature.integration.test.ts',
    '**/__tests__/ergo-reasoning.integration.test.ts',
    '**/__tests__/reasoning-depth.integration.test.ts',
    '**/__tests__/matplotlib-japanese-font.integration.test.ts',
    '**/__tests__/agentcore-web-search.integration.test.ts',
    '**/__tests__/view-image.integration.test.ts',
  ],
  testPathIgnorePatterns: ['/node_modules/'],
  testTimeout: 60000,
};
