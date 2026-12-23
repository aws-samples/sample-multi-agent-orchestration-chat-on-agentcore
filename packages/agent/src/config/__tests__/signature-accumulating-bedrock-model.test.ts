/**
 * Claude Opus 5.6 can split one thinking block's signature across several
 * deltas. The SDK keeps only the last signature delta, so the stream must
 * report each one as the running concatenation.
 */
import { describe, it, expect, jest, afterEach } from '@jest/globals';
import {
  BedrockModel,
  Message,
  ReasoningBlock,
  TextBlock,
  ToolUseBlock,
  ToolResultBlock,
  type ModelStreamEvent,
} from '@strands-agents/sdk';
import {
  accumulateReasoningSignatures,
  signatureSegmentCount,
  stripReasoningExceptLatest,
  SignatureAccumulatingBedrockModel,
  REASONING_ONLY_PLACEHOLDER,
} from '../signature-accumulating-bedrock-model.js';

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

const SPLIT = 'CAQSaaaa' + 'CAQSbbbb';
const SINGLE = 'CAQSaaaabbbb';

function toolTurn(signature: string, id: string): Message[] {
  return [
    new Message({
      role: 'assistant',
      content: [
        new ReasoningBlock({ text: 'plan', signature }),
        new ToolUseBlock({ name: 'sh', toolUseId: id, input: {} }),
      ],
    }),
    new Message({
      role: 'user',
      content: [
        new ToolResultBlock({ toolUseId: id, status: 'success', content: [new TextBlock('ok')] }),
      ],
    }),
  ];
}

const hasReasoning = (m: Message) => m.content.some((b) => b.type === 'reasoningBlock');

describe('signatureSegmentCount', () => {
  it('counts 4-aligned segment headers only', () => {
    expect(signatureSegmentCount(SINGLE)).toBe(1);
    expect(signatureSegmentCount(SPLIT)).toBe(2);
    expect(signatureSegmentCount('CAQSxCAQS')).toBe(1); // unaligned recurrence
    expect(signatureSegmentCount('')).toBe(0);
  });
});

describe('stripReasoningExceptLatest', () => {
  it('keeps the latest assistant reasoning and drops older matches', () => {
    const messages = [
      new Message({ role: 'user', content: [new TextBlock('go')] }),
      ...toolTurn(SPLIT, 't1'),
      ...toolTurn(SINGLE, 't2'),
      ...toolTurn(SPLIT, 't3'),
    ];
    const split = (b: Message['content'][number]) =>
      signatureSegmentCount((b as ReasoningBlock).signature ?? '') > 1;
    expect(stripReasoningExceptLatest(messages, split)).toBe(1);
    expect(hasReasoning(messages[1])).toBe(false);
    expect(hasReasoning(messages[3])).toBe(true);
    expect(hasReasoning(messages[5])).toBe(true);
    expect(messages[1].content.map((b) => b.type)).toEqual(['toolUseBlock']);
  });

  it('replaces a reasoning-only message with a placeholder', () => {
    const messages = [
      new Message({ role: 'user', content: [new TextBlock('a')] }),
      new Message({
        role: 'assistant',
        content: [new ReasoningBlock({ text: 'x', signature: SPLIT })],
      }),
      new Message({ role: 'user', content: [new TextBlock('b')] }),
      new Message({ role: 'assistant', content: [new TextBlock('reply')] }),
    ];
    expect(stripReasoningExceptLatest(messages, () => true)).toBe(1);
    expect((messages[1].content[0] as TextBlock).text).toBe(REASONING_ONLY_PLACEHOLDER);
  });
});

describe('SignatureAccumulatingBedrockModel.stream', () => {
  afterEach(() => jest.restoreAllMocks());

  async function drain(model: BedrockModel, messages: Message[]) {
    const out: ModelStreamEvent[] = [];
    for await (const e of model.stream(messages)) out.push(e);
    return out;
  }

  const ok = async function* () {
    yield { type: 'modelMessageStartEvent', role: 'assistant' } as ModelStreamEvent;
  };
  const invalid = () => {
    // eslint-disable-next-line require-yield
    return (async function* () {
      throw new Error('The model returned the following errors: The provided request is not valid');
    })();
  };

  it('retries once without older reasoning after an invalid-request rejection', async () => {
    const spy = jest
      .spyOn(BedrockModel.prototype, 'stream')
      .mockImplementationOnce(invalid)
      .mockImplementationOnce(ok);
    const messages = [
      new Message({ role: 'user', content: [new TextBlock('go')] }),
      ...toolTurn(SINGLE, 't1'),
      ...toolTurn(SINGLE, 't2'),
    ];
    const out = await drain(
      new SignatureAccumulatingBedrockModel({ region: 'us-east-1' }),
      messages
    );
    expect(spy).toHaveBeenCalledTimes(2);
    expect(out).toHaveLength(1);
    expect(hasReasoning(messages[1])).toBe(false);
    expect(hasReasoning(messages[3])).toBe(true);
  });

  it('rethrows when there is no older reasoning to remove', async () => {
    jest.spyOn(BedrockModel.prototype, 'stream').mockImplementation(invalid);
    const messages = [
      new Message({ role: 'user', content: [new TextBlock('go')] }),
      ...toolTurn(SINGLE, 't1'),
    ];
    await expect(
      drain(new SignatureAccumulatingBedrockModel({ region: 'us-east-1' }), messages)
    ).rejects.toThrow('The provided request is not valid');
  });

  it('drops older split-signature reasoning before the call', async () => {
    jest.spyOn(BedrockModel.prototype, 'stream').mockImplementation(ok);
    const messages = [
      new Message({ role: 'user', content: [new TextBlock('go')] }),
      ...toolTurn(SPLIT, 't1'),
      ...toolTurn(SPLIT, 't2'),
    ];
    await drain(new SignatureAccumulatingBedrockModel({ region: 'us-east-1' }), messages);
    expect(hasReasoning(messages[1])).toBe(false);
    expect(hasReasoning(messages[3])).toBe(true);
  });
});
