/**
 * Amazon Ergo 1.0 — Converse-native effort + reasoning round-trip (integration).
 *
 * Pins what the registry entry assumes, against the real ConverseStream API:
 *   - effort is sent as top-level `outputConfig.effort` (via createBedrockModel's
 *     `additionalArgs`) and accepted for every depth; Ergo validates the value
 *     there (unknown values → 400), unlike additionalModelRequestFields.
 *   - depth `off` sends nothing and still succeeds (Ergo rejects `none`).
 *   - a tool-using turn's redacted reasoning survives the Memory codec and is
 *     accepted on re-send under a different system prompt (no stripPriorReasoning).
 *
 * Opt-in: RUN_ERGO_REASONING_INTEGRATION=1, with credentials for
 * bedrock:InvokeModelWithResponseStream on global.amazon.ergo-1.0 and a
 * BEDROCK_REGION that has the Global profile (e.g. ap-northeast-1).
 *
 *   cd packages/agent
 *   RUN_ERGO_REASONING_INTEGRATION=1 BEDROCK_REGION=ap-northeast-1 \
 *     npm run test:integration -- ergo-reasoning
 */

import { it, expect } from '@jest/globals';
import {
  Agent,
  Message,
  SlidingWindowConversationManager,
  tool,
  type ContentBlock,
} from '@strands-agents/sdk';
import { z } from 'zod';
import { createBedrockModel } from '../../../config/bedrock.js';
import { contentBlockToWire, wireToContentBlock } from '../../../libs/codec/content-block-codec.js';
import { describeIfEnv } from '../../../tests/integration-helpers.js';

const ERGO = 'global.amazon.ergo-1.0';

const describeErgo = describeIfEnv(
  ['RUN_ERGO_REASONING_INTEGRATION'],
  'Amazon Ergo reasoning integration'
);

function textOf(message: { content: readonly unknown[] }): string {
  return message.content
    .filter((b) => (b as { type?: string }).type === 'textBlock')
    .map((b) => (b as { text?: string }).text || '')
    .join('');
}

function blockTypes(messages: readonly Message[]): string[] {
  return messages.flatMap((m) => m.content.map((b) => (b as { type: string }).type));
}

async function streamAll(agent: Agent, prompt: string): Promise<void> {
  for await (const _event of agent.stream(prompt)) {
    void _event;
  }
}

function roundTripThroughMemory(message: Message): ContentBlock[] {
  const wire = message.content.map((block) => contentBlockToWire(block as ContentBlock));
  const json = JSON.parse(JSON.stringify(wire));
  return json.map((w: unknown) => wireToContentBlock(w as never));
}

const multiply = tool({
  name: 'multiply',
  description: 'Multiply two integers exactly.',
  inputSchema: z.object({ a: z.number(), b: z.number() }),
  callback: async ({ a, b }: { a: number; b: number }) => String(a * b),
});

function ergoAgent(
  reasoningEffort: 'off' | 'low' | 'high' | 'max',
  systemPrompt: string,
  messages?: Message[]
): Agent {
  return new Agent({
    model: createBedrockModel({ modelId: ERGO, reasoningEffort }),
    systemPrompt,
    tools: [multiply],
    ...(messages ? { messages } : {}),
    printer: false,
    conversationManager: new SlidingWindowConversationManager({ windowSize: 20 }),
  });
}

describeErgo('Amazon Ergo 1.0', () => {
  it.each(['off', 'low', 'high', 'max'] as const)(
    'accepts depth %s and answers with reasoning',
    async (depth) => {
      const agent = ergoAgent(depth, 'Answer concisely.');
      await streamAll(agent, 'What is 17 multiplied by 23? Reply with the number.');
      expect(textOf(agent.messages[agent.messages.length - 1])).toMatch(/391/);
      expect(blockTypes(agent.messages)).toContain('reasoningBlock');
    },
    180_000
  );

  it('replays tool-turn reasoning after a Memory round-trip and a system prompt change', async () => {
    const agent = ergoAgent('low', 'Always use the multiply tool for arithmetic. Time: 10:00');
    await streamAll(agent, 'Use the tool to compute 123 * 456.');
    expect(blockTypes(agent.messages)).toEqual(
      expect.arrayContaining(['reasoningBlock', 'toolUseBlock', 'toolResultBlock'])
    );
    expect(textOf(agent.messages[agent.messages.length - 1])).toMatch(/56,?088/);

    const restored = agent.messages.map(
      (m) => new Message({ role: m.role, content: roundTripThroughMemory(m) })
    );
    const resumed = ergoAgent(
      'low',
      'Always use the multiply tool for arithmetic. Time: 11:00. Memory: user likes short answers.',
      restored
    );
    await streamAll(resumed, 'Now multiply that result by 2 with the tool.');
    expect(textOf(resumed.messages[resumed.messages.length - 1])).toMatch(/112,?176/);
  }, 240_000);
});
