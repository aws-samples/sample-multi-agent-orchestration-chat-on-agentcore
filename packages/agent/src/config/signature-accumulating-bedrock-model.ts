import { BedrockModel, TextBlock } from '@strands-agents/sdk';
import type { Message, ModelStreamEvent, StreamOptions } from '@strands-agents/sdk';
import { logger } from '../libs/logger/index.js';

/** Stands in for a reply whose only content was reasoning that had to be removed. */
export const REASONING_ONLY_PLACEHOLDER = '[reasoning omitted]';

/**
 * BedrockModel that copes with Claude Opus 5.6 splitting one thinking block
 * into several signed segments (stream order: text, signature, text, signature
 * inside a single content block).
 *
 * 1. Each signature delta is reported as the signature accumulated so far.
 *    Why: the SDK (verified through 1.29.0) appends reasoning `text` but
 *    *overwrites* `signature`, so only the last segment's signature was kept
 *    and the very next request was rejected. Cumulative deltas turn the SDK's
 *    last-wins overwrite into the full concatenation without patching the SDK.
 *
 * 2. Before every call, split-signature reasoning is removed from every
 *    assistant message except the latest one.
 *    Why: reproduced against Bedrock — a request carrying two split blocks is
 *    intermittently rejected ("The provided request is not valid") whatever the
 *    encoding (joined, one block per segment, last segment only), and dropping
 *    either block makes it pass. Only the latest assistant message's thinking
 *    must be sent back during tool use, so older reasoning is safe to drop.
 *
 * 3. If a call is still rejected that way before anything streamed, all
 *    reasoning except the latest assistant message's is removed and the call
 *    is retried once — the rejection rule is not fully understood, so (2)
 *    alone may miss a case.
 */
export class SignatureAccumulatingBedrockModel extends BedrockModel {
  override async *stream(
    messages: Message[],
    options?: StreamOptions
  ): AsyncGenerator<ModelStreamEvent> {
    const dropped = stripReasoningExceptLatest(messages, hasSplitSignature);
    if (dropped > 0) {
      logger.info({ dropped }, '[SPLIT_SIGNATURE] Dropped older split-signature reasoning');
    }

    let streamed = false;
    try {
      for await (const event of accumulateReasoningSignatures(super.stream(messages, options))) {
        streamed = true;
        yield event;
      }
    } catch (error) {
      if (streamed || !isInvalidRequestError(error)) throw error;
      const removed = stripReasoningExceptLatest(messages, () => true);
      if (removed === 0) throw error;
      logger.warn(
        { removed },
        '[SPLIT_SIGNATURE] Request rejected as invalid; retrying once without older reasoning'
      );
      yield* accumulateReasoningSignatures(super.stream(messages, options));
    }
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

// Every Claude thinking signature segment is a base64 protobuf starting with
// the same header ("CAQS"). A segment boundary is a 4-char-aligned recurrence,
// so a joined signature has more than one.
const SEGMENT_HEADER = 'CAQS';

export function signatureSegmentCount(signature: string): number {
  let count = 0;
  for (let i = 0; i < signature.length; i += 4) {
    if (signature.startsWith(SEGMENT_HEADER, i)) count++;
  }
  return count;
}

function hasSplitSignature(block: Message['content'][number]): boolean {
  return (
    block.type === 'reasoningBlock' &&
    signatureSegmentCount((block as { signature?: string }).signature ?? '') > 1
  );
}

/**
 * Remove reasoning blocks matching `shouldDrop` from every assistant message
 * except the latest. A message left with no content gets a placeholder text
 * block so role alternation and non-empty content hold. Mutates in place.
 */
export function stripReasoningExceptLatest(
  messages: Message[],
  shouldDrop: (block: Message['content'][number]) => boolean
): number {
  let latest = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'assistant') {
      latest = i;
      break;
    }
  }
  let removed = 0;
  for (let i = 0; i < latest; i++) {
    const message = messages[i];
    if (message.role !== 'assistant') continue;
    const content = message.content;
    for (let j = content.length - 1; j >= 0; j--) {
      if (content[j].type === 'reasoningBlock' && shouldDrop(content[j])) {
        content.splice(j, 1);
        removed++;
      }
    }
    if (content.length === 0) content.push(new TextBlock(REASONING_ONLY_PLACEHOLDER));
  }
  return removed;
}

function isInvalidRequestError(error: unknown): boolean {
  const text = `${(error as Error)?.message ?? ''} ${(error as { cause?: Error })?.cause?.message ?? ''}`;
  return text.includes('The provided request is not valid');
}
