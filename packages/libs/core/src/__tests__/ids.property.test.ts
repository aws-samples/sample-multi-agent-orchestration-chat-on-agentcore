import { describe, it, expect, vi, afterEach } from 'vitest';
import fc from 'fast-check';
import * as cryptoModule from '../crypto.js';
import {
  generateSessionId,
  isSessionId,
  parseSessionId,
  SESSION_ID_LENGTH,
} from '../session-id.js';
import { parseRuntimeSessionId, toRuntimeSessionId } from '../runtime-session-id.js';
import { isUserId, parseUserId } from '../user-id.js';
import { isAgentId, parseAgentId } from '../agent-id.js';
import { isTriggerId, parseTriggerId } from '../trigger-id.js';
import { isIdentityId, parseIdentityId } from '../identity-id.js';

const sessionIdArb = fc.stringMatching(/^[a-zA-Z0-9]{33}$/).map((value) => parseSessionId(value));

afterEach(() => {
  vi.restoreAllMocks();
});

describe('generateSessionId (property-based)', () => {
  it('returns a valid SessionId for any stream of random bytes', () => {
    fc.assert(
      fc.property(
        fc.array(fc.uint8Array({ minLength: 1, maxLength: 80 }), { minLength: 1, maxLength: 4 }),
        (batches) => {
          let call = 0;
          vi.spyOn(cryptoModule, 'getSecureRandomBytes').mockImplementation((size) => {
            // Replay the generated batches, then fall back to alphabet-safe
            // bytes so a hostile stream (all rejected) still terminates.
            const batch = batches[call++];
            return batch ? batch.slice(0, size) : new Uint8Array(size);
          });
          const id = generateSessionId();
          expect(id).toHaveLength(SESSION_ID_LENGTH);
          expect(isSessionId(id)).toBe(true);
        }
      ),
      { numRuns: 500 }
    );
  });
});

describe('runtime session IDs (property-based)', () => {
  it('round-trip through toRuntimeSessionId / parseRuntimeSessionId', () => {
    fc.assert(
      fc.property(
        sessionIdArb,
        fc.constantFrom('user', 'machine') as fc.Arbitrary<'user' | 'machine'>,
        (id, kind) => {
          expect(parseRuntimeSessionId(toRuntimeSessionId(id, kind))).toEqual({
            sessionId: id,
            kind,
          });
          expect(parseRuntimeSessionId(id)).toEqual({ sessionId: id, kind: 'plain' });
        }
      )
    );
  });

  it('only parses strings that it could have produced', () => {
    const candidateArb = fc.oneof(
      fc.string({ maxLength: 40 }),
      fc.tuple(sessionIdArb, fc.string({ maxLength: 2 })).map(([id, s]) => id + s)
    );
    fc.assert(
      fc.property(candidateArb, (value) => {
        const parsed = parseRuntimeSessionId(value);
        if (!parsed) return;
        expect(
          parsed.kind === 'plain'
            ? parsed.sessionId
            : toRuntimeSessionId(parsed.sessionId, parsed.kind)
        ).toBe(value);
      }),
      { numRuns: 1000 }
    );
  });
});

describe('branded ID parsers (property-based)', () => {
  const uuidArb = fc.uuid();
  const cases = [
    {
      name: 'SessionId',
      is: isSessionId,
      parse: parseSessionId,
      valid: sessionIdArb as fc.Arbitrary<string>,
    },
    { name: 'UserId', is: isUserId, parse: parseUserId, valid: uuidArb },
    { name: 'AgentId', is: isAgentId, parse: parseAgentId, valid: uuidArb },
    { name: 'TriggerId', is: isTriggerId, parse: parseTriggerId, valid: uuidArb },
    {
      name: 'IdentityId',
      is: isIdentityId,
      parse: parseIdentityId,
      valid: fc
        .tuple(
          fc.constantFrom('us-east-1', 'ap-northeast-1', 'eu-central-2', 'us-gov-west-1'),
          uuidArb
        )
        .map(([region, id]) => `${region}:${id}`),
    },
  ];

  it.each(cases)('$name: parse accepts exactly what the guard accepts', ({ is, parse, valid }) => {
    fc.assert(
      fc.property(fc.oneof(valid, fc.string({ maxLength: 60 })), (value) => {
        if (is(value)) {
          expect(parse(value)).toBe(value);
        } else {
          expect(() => parse(value)).toThrow();
        }
      }),
      { numRuns: 500 }
    );
  });

  it.each(cases)('$name: every generated valid value is accepted', ({ is, valid }) => {
    fc.assert(
      fc.property(valid, (value) => {
        expect(is(value)).toBe(true);
      })
    );
  });
});
