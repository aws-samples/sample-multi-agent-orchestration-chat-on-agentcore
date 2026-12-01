/**
 * Round-trip tests for the blocks added in @strands-agents/sdk 1.26
 * (InjectedBlock / SummaryBlock / UnknownBlock). Restored blocks must be SDK
 * instances, otherwise `toJSON()` is missing when the next turn replays them.
 */

import { describe, it, expect } from '@jest/globals';
import { InjectedBlock, SummaryBlock, UnknownBlock } from '@strands-agents/sdk';
import { contentBlockToWire, wireToContentBlock } from '../content-block-codec.js';

const persist = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

describe('SDK 1.26 content blocks codec round-trip', () => {
  it('injectedBlock keeps text and source', () => {
    const wire = contentBlockToWire(new InjectedBlock({ text: 'cwd: /repo', source: 'env' }));
    expect(wire).toEqual({ type: 'injectedBlock', text: 'cwd: /repo', source: 'env' });

    const restored = wireToContentBlock(persist(wire));
    expect(restored).toBeInstanceOf(InjectedBlock);
    expect((restored as InjectedBlock).injected).toEqual({ text: 'cwd: /repo', source: 'env' });
  });

  it('summaryBlock keeps text, provider and signature', () => {
    const block = new SummaryBlock({
      text: 'earlier turns',
      provider: 'anthropic',
      signature: 's',
    });
    const wire = contentBlockToWire(block);
    expect(wire).toEqual({
      type: 'summaryBlock',
      text: 'earlier turns',
      provider: 'anthropic',
      signature: 's',
    });

    const restored = wireToContentBlock(persist(wire)) as SummaryBlock;
    expect(restored).toBeInstanceOf(SummaryBlock);
    expect(restored.text).toBe('earlier turns');
    expect(restored.provider).toBe('anthropic');
    expect(restored.signature).toBe('s');
  });

  it('summaryBlock omits absent optional fields', () => {
    expect(contentBlockToWire(new SummaryBlock({ text: 'x' }))).toEqual({
      type: 'summaryBlock',
      text: 'x',
    });
  });

  it('unknownBlock keeps raw data verbatim', () => {
    const data = { futureBlock: { foo: 1 } };
    const wire = contentBlockToWire(new UnknownBlock(data));
    expect(wire).toEqual({ type: 'unknownBlock', data });

    const restored = wireToContentBlock(persist(wire)) as UnknownBlock;
    expect(restored).toBeInstanceOf(UnknownBlock);
    expect(restored.toJSON()).toEqual(data);
  });
});
