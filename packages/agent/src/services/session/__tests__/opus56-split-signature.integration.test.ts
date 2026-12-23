/**
 * Claude Opus 5.6 — split thinking signature regression (integration).
 *
 * Reproduces the production failure
 *
 *   The model returned the following errors: The provided request is not valid
 *
 * Opus 5.6 sometimes signs one thinking block in two segments (stream order:
 * text, signature, text, signature inside a single content block). A tool loop
 * that accumulates two such blocks was rejected on the following call (2 of 3
 * raw-API runs), whatever the encoding of the blocks. The model returned by
 * createBedrockModel keeps the full signature and drops older split reasoning,
 * so the loop must complete.
 *
 * The split is not deterministic, so the turn is repeated until at least two
 * split blocks occurred in one turn (up to MAX_ATTEMPTS). The deterministic
 * half — the SDK keeping only the last segment — is covered by the unit test
 * config/__tests__/split-signature-aggregation.test.ts.
 *
 * OPT-IN: calls the real Bedrock ConverseStream API (several dozen calls).
 *   cd packages/agent
 *   RUN_BEDROCK_OPUS56_INTEGRATION=1 BEDROCK_REGION=ap-northeast-1 \
 *     npm run test:integration -- opus56-split-signature
 */

import { it, expect } from '@jest/globals';
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { Agent, AfterModelCallEvent, tool } from '@strands-agents/sdk';
import { z } from 'zod';
import { createBedrockModel } from '../../../config/bedrock.js';
import { signatureSegmentCount } from '../../../config/signature-accumulating-bedrock-model.js';
import { describeIfEnv } from '../../../tests/integration-helpers.js';

const OPUS_5_6 = 'global.anthropic.claude-opus-5-6';
const MAX_ATTEMPTS = 4;
const SRC_ROOT = resolve(process.cwd(), 'src');

const describeOpus56 = describeIfEnv(
  ['RUN_BEDROCK_OPUS56_INTEGRATION'],
  'Opus 5.6 split signature integration'
);

// Read-only access to this package's sources gives the model a realistic,
// multi-step review task (the production failure happened during a PR review).
const listFiles = tool({
  name: 'list_files',
  description: 'List source files under a directory of packages/agent/src',
  inputSchema: z.object({ dir: z.string().describe('path relative to src, e.g. "config"') }),
  callback: ({ dir }) => {
    const abs = resolve(SRC_ROOT, dir);
    if (!abs.startsWith(SRC_ROOT)) return 'outside src';
    return readdirSync(abs, { recursive: true })
      .map(String)
      .filter((f) => f.endsWith('.ts'))
      .join('\n');
  },
});

const readFile = tool({
  name: 'read_file',
  description: 'Read a source file under packages/agent/src',
  inputSchema: z.object({ path: z.string().describe('path relative to src') }),
  callback: ({ path }) => {
    const abs = resolve(SRC_ROOT, path);
    if (!abs.startsWith(SRC_ROOT)) return 'outside src';
    try {
      return readFileSync(abs, 'utf8').slice(0, 20000);
    } catch {
      return `not found: ${relative(SRC_ROOT, join(SRC_ROOT, path))}`;
    }
  },
});

const SYSTEM_PROMPT =
  'あなたはコードレビュアーです。ツールを呼ぶ前に必ず日本語で1〜2文の進捗報告をユーザー向けに書いてください。';
const PROMPT =
  'config/signature-accumulating-bedrock-model.ts と services/session 配下の reasoning 関連フック、' +
  'config/bedrock.ts を、関連ファイルを複数回に分けて読みながら丁寧にレビューして。';

describeOpus56('Claude Opus 5.6 split thinking signature', () => {
  it('completes a tool loop that accumulates split-signature thinking blocks', async () => {
    let maxSplitsInTurn = 0;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS && maxSplitsInTurn < 2; attempt++) {
      let splits = 0;
      let calls = 0;
      const agent = new Agent({
        model: createBedrockModel({ modelId: OPUS_5_6, reasoningEffort: 'high' }),
        systemPrompt: SYSTEM_PROMPT,
        tools: [listFiles, readFile],
        printer: false,
      });
      agent.addHook(AfterModelCallEvent, (event) => {
        calls++;
        const content = event.stopData?.message.content ?? [];
        if (
          content.some(
            (b) =>
              b.type === 'reasoningBlock' &&
              signatureSegmentCount((b as { signature?: string }).signature ?? '') > 1
          )
        ) {
          splits++;
        }
      });

      // Throws "The provided request is not valid" without the fix.
      const result = await agent.invoke(PROMPT);

      console.log(`attempt ${attempt}: ${calls} model calls, ${splits} split-signature blocks`);
      expect(result.stopReason).toBe('endTurn');
      maxSplitsInTurn = Math.max(maxSplitsInTurn, splits);
    }
    if (maxSplitsInTurn < 2) {
      console.warn('Opus 5.6 did not split two signatures in one turn; regression not exercised');
    }
  }, 1_800_000);
});
