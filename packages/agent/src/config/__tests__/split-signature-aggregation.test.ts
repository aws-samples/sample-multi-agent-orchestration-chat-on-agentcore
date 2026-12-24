/**
 * Reproduces, against the real Strands SDK aggregation (`streamAggregated`),
 * the Opus 5.6 failure where a thinking block's signature arrives in two
 * segments (stream order: text, signature, text, signature in one block).
 *
 * Only the Bedrock transport is replaced: `BedrockModel.prototype.stream`
 * yields the event sequence captured from Opus 5.6, so the SDK's own
 * aggregator decides what ends up in the stored ReasoningBlock.
 */
import { describe, it, expect, jest, afterEach } from '@jest/globals';
import {
  BedrockModel,
  Message,
  TextBlock,
  ReasoningBlock,
  type ModelStreamEvent,
} from '@strands-agents/sdk';
import { SignatureAccumulatingBedrockModel } from '../signature-accumulating-bedrock-model.js';

const SEGMENT_1 = 'CAQSsegmentOne1';
const SEGMENT_2 = 'CAQSsegmentTwo2';

const splitSignatureStream = async function* (): AsyncGenerator<ModelStreamEvent> {
  yield { type: 'modelMessageStartEvent', role: 'assistant' } as ModelStreamEvent;
  yield { type: 'modelContentBlockStartEvent' } as ModelStreamEvent;
  for (const delta of [
    { text: 'first thought. ' },
    { signature: SEGMENT_1 },
    { text: 'second thought.' },
    { signature: SEGMENT_2 },
  ]) {
    yield {
      type: 'modelContentBlockDeltaEvent',
      delta: { type: 'reasoningContentDelta', ...delta },
    } as ModelStreamEvent;
  }
  yield { type: 'modelContentBlockStopEvent' } as ModelStreamEvent;
  yield { type: 'modelContentBlockStartEvent' } as ModelStreamEvent;
  yield {
    type: 'modelContentBlockDeltaEvent',
    delta: { type: 'textDelta', text: 'answer' },
  } as ModelStreamEvent;
  yield { type: 'modelContentBlockStopEvent' } as ModelStreamEvent;
  yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' } as ModelStreamEvent;
};

async function aggregate(model: BedrockModel): Promise<ReasoningBlock> {
  const messages = [new Message({ role: 'user', content: [new TextBlock('q')] })];
  const generator = model.streamAggregated(messages);
  let next = await generator.next();
  while (!next.done) next = await generator.next();
  const block = next.value.message.content.find((b) => b.type === 'reasoningBlock');
  if (!block) throw new Error('no reasoning block aggregated');
  return block as ReasoningBlock;
}

describe('split thinking signature through the SDK aggregator', () => {
  afterEach(() => jest.restoreAllMocks());

  it('reproduces the bug: plain BedrockModel keeps only the last segment', async () => {
    jest.spyOn(BedrockModel.prototype, 'stream').mockImplementation(splitSignatureStream);
    const block = await aggregate(new BedrockModel({ region: 'us-east-1' }));
    expect(block.text).toBe('first thought. second thought.');
    // This truncated signature is what made the next request fail.
    expect(block.signature).toBe(SEGMENT_2);
  });

  it('SignatureAccumulatingBedrockModel keeps the full signature', async () => {
    jest.spyOn(BedrockModel.prototype, 'stream').mockImplementation(splitSignatureStream);
    const block = await aggregate(new SignatureAccumulatingBedrockModel({ region: 'us-east-1' }));
    expect(block.text).toBe('first thought. second thought.');
    expect(block.signature).toBe(SEGMENT_1 + SEGMENT_2);
  });
});
