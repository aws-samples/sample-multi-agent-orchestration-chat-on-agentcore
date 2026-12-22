import { BedrockModel } from '@strands-agents/sdk';
import type { Message, ModelStreamEvent, StreamOptions } from '@strands-agents/sdk';

/**
 * BedrockModel whose stream reports each reasoning signature delta as the
 * signature accumulated so far within the content block.
 *
 * Why: the SDK (verified through 1.29.0) aggregates `reasoningContentDelta`
 * by appending `text` but *overwriting* `signature`. Claude Opus 5.6 can split
 * one thinking block's signature across several deltas (seen in production:
 * a 4560-char signature = two `CAQS…` parts), so the stored block kept only
 * the last part and the next request was rejected with "The provided request
 * is not valid". Making every delta cumulative turns the SDK's last-wins
 * overwrite into the full concatenation without patching the SDK.
 */
export class SignatureAccumulatingBedrockModel extends BedrockModel {
  override async *stream(
    messages: Message[],
    options?: StreamOptions
  ): AsyncGenerator<ModelStreamEvent> {
    yield* accumulateReasoningSignatures(super.stream(messages, options));
  }
}

export async function* accumulateReasoningSignatures(
  events: AsyncIterable<ModelStreamEvent>
): AsyncGenerator<ModelStreamEvent> {
  let signature = '';
  for await (const event of events) {
    if (
      event.type === 'modelContentBlockStartEvent' ||
      event.type === 'modelContentBlockStopEvent'
    ) {
      signature = '';
    } else if (
      event.type === 'modelContentBlockDeltaEvent' &&
      event.delta.type === 'reasoningContentDelta' &&
      event.delta.signature
    ) {
      signature += event.delta.signature;
      yield { ...event, delta: { ...event.delta, signature } };
      continue;
    }
    yield event;
  }
}
