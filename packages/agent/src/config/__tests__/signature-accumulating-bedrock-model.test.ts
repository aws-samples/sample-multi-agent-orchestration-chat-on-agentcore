/**
 * Claude Opus 5.6 can split one thinking block's signature across several
 * deltas. The SDK keeps only the last signature delta, so the stream must
 * report each one as the running concatenation.
 */
import { describe, it, expect } from '@jest/globals';
import type { ModelStreamEvent } from '@strands-agents/sdk';
import { accumulateReasoningSignatures } from '../signature-accumulating-bedrock-model.js';

async function collect(events: ModelStreamEvent[]): Promise<ModelStreamEvent[]> {
  async function* source() {
    yield* events;
  }
  const out: ModelStreamEvent[] = [];
  for await (const e of accumulateReasoningSignatures(source())) out.push(e);
  return out;
}

const start = { type: 'modelContentBlockStartEvent' } as ModelStreamEvent;
const stop = { type: 'modelContentBlockStopEvent' } as ModelStreamEvent;
const reasoning = (delta: { text?: string; signature?: string }) =>
  ({
    type: 'modelContentBlockDeltaEvent',
    delta: { type: 'reasoningContentDelta', ...delta },
  }) as ModelStreamEvent;

function lastSignature(events: ModelStreamEvent[]): string | undefined {
  let sig: string | undefined;
  for (const e of events) {
    if (e.type === 'modelContentBlockDeltaEvent' && e.delta.type === 'reasoningContentDelta') {
      if (e.delta.signature) sig = e.delta.signature; // mirrors the SDK's overwrite
    }
  }
  return sig;
}

describe('accumulateReasoningSignatures', () => {
  it('turns split signature deltas into the full concatenation under last-wins', async () => {
    const out = await collect([
      start,
      reasoning({ text: 'think' }),
      reasoning({ signature: 'CAQSpart1' }),
      reasoning({ signature: 'CAQSpart2' }),
      stop,
    ]);
    expect(lastSignature(out)).toBe('CAQSpart1CAQSpart2');
    expect(out).toHaveLength(5);
  });

  it('leaves a single signature delta and text deltas unchanged', async () => {
    const events = [start, reasoning({ text: 'a', signature: 'CAQSonly' }), stop];
    const out = await collect(events);
    expect(out).toEqual(events);
  });

  it('does not carry a signature across content blocks', async () => {
    const out = await collect([
      start,
      reasoning({ signature: 'CAQSfirst' }),
      stop,
      start,
      reasoning({ signature: 'CAQSsecond' }),
      stop,
    ]);
    const sigs = out.flatMap((e) =>
      e.type === 'modelContentBlockDeltaEvent' && e.delta.type === 'reasoningContentDelta'
        ? [e.delta.signature]
        : []
    );
    expect(sigs).toEqual(['CAQSfirst', 'CAQSsecond']);
  });
});
