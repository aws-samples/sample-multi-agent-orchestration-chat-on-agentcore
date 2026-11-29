/**
 * Integration test: runtime session pinning against a DEPLOYED Runtime.
 *
 * Exercises what no local run can: AgentCore Runtime V2 pins a runtime session
 * to its first caller's sub, so humans use `<id>u` and automation `<id>m` for
 * the same conversation (see docs/adr/runtime-session-pinning.md). It calls the
 * real `/invocations`, `/commands` and `/stopruntimesession` endpoints.
 *
 * Only one LLM turn per side runs. Everything else uses `{ warmup: true }` or
 * a ghost turn lock written to DynamoDB: a turn rejected by the lock answers
 * before `createAgent`. Which microVM serves a runtime session is told apart by
 * a marker file in /tmp, because `boot_id` repeats across V2 snapshot restores.
 *
 * Prerequisites:
 *   - A V2 Runtime deployed (`runtimePlatformVersion: 'V2'`).
 *   - packages/agent/.env from `npm run setup-env`, plus
 *       AGENTCORE_RUNTIME_ARN=<AgentRuntimeArn stack output>
 *     Variables already set in the shell take precedence over .env.
 *   - AWS credentials allowed to manage users in the User Pool, read the
 *     machine client secret, and write the sessions table.
 *
 * The test creates (and deletes) a temporary Cognito user.
 *
 * Run:
 *   cd packages/agent
 *   npm run test:integration -- runtime-session-pinning
 */

import { afterAll, beforeAll, expect, test } from '@jest/globals';
import {
  AdminCreateUserCommand,
  AdminDeleteUserCommand,
  AdminSetUserPasswordCommand,
  CognitoIdentityProviderClient,
  DescribeUserPoolClientCommand,
  DescribeUserPoolCommand,
  InitiateAuthCommand,
} from '@aws-sdk/client-cognito-identity-provider';
import {
  CognitoIdentityClient,
  DescribeIdentityPoolCommand,
  GetIdCommand,
  GetOpenIdTokenForDeveloperIdentityCommand,
} from '@aws-sdk/client-cognito-identity';
import { DynamoDBClient, GetItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { BedrockAgentCoreClient, ListEventsCommand } from '@aws-sdk/client-bedrock-agentcore';
import { generateSessionId, toRuntimeSessionId, type SessionId } from '@moca/core';
import { randomBytes } from 'crypto';
import { config as loadDotenv } from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';
import { describeIfEnv } from './integration-helpers.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// Explicit env wins over .env, so the test can target another environment.
loadDotenv({ path: path.resolve(__dirname, '../../.env'), override: false });

const REQUIRED = [
  'AWS_REGION',
  'AGENTCORE_RUNTIME_ARN',
  'AGENTCORE_MEMORY_ID',
  'COGNITO_USER_POOL_ID',
  'COGNITO_USER_POOL_CLIENT_ID',
  'COGNITO_MACHINE_USER_CLIENT_ID',
  'IDENTITY_POOL_ID',
  'SESSIONS_TABLE_NAME',
];

const TURN_TIMEOUT_MS = 240_000;

// ── callers ────────────────────────────────────────────────────────────────

interface Caller {
  /** Bearer access token. */
  accessToken: string;
  /** User Pool ID token (human) or developer-auth OpenID token (machine). */
  idToken: string;
}

interface Env {
  region: string;
  base: string;
  human: Caller;
  machine: Caller;
  userSub: string;
  identityId: string;
  username: string;
}

let env: Env;

const cognitoIdp = () => new CognitoIdentityProviderClient({ region: process.env.AWS_REGION });
const cognitoIdentity = () => new CognitoIdentityClient({ region: process.env.AWS_REGION });

async function setUp(): Promise<Env> {
  const region = process.env.AWS_REGION!;
  const poolId = process.env.COGNITO_USER_POOL_ID!;
  const webClientId = process.env.COGNITO_USER_POOL_CLIENT_ID!;
  const machineClientId = process.env.COGNITO_MACHINE_USER_CLIENT_ID!;
  const identityPoolId = process.env.IDENTITY_POOL_ID!;
  const idp = cognitoIdp();

  // Temporary human.
  const username = `pinning-it-${randomBytes(4).toString('hex')}`;
  const password = `Pt${randomBytes(12).toString('base64url')}9!`;
  await idp.send(
    new AdminCreateUserCommand({
      UserPoolId: poolId,
      Username: username,
      MessageAction: 'SUPPRESS',
    })
  );
  await idp.send(
    new AdminSetUserPasswordCommand({
      UserPoolId: poolId,
      Username: username,
      Password: password,
      Permanent: true,
    })
  );
  const auth = await idp.send(
    new InitiateAuthCommand({
      ClientId: webClientId,
      AuthFlow: 'USER_PASSWORD_AUTH',
      AuthParameters: { USERNAME: username, PASSWORD: password },
    })
  );
  const human: Caller = {
    accessToken: auth.AuthenticationResult!.AccessToken!,
    idToken: auth.AuthenticationResult!.IdToken!,
  };
  const userSub = jwtSub(human.accessToken);

  // Machine user (client credentials), as the Trigger Lambda does.
  const [{ UserPoolClient }, { UserPool }] = await Promise.all([
    idp.send(new DescribeUserPoolClientCommand({ UserPoolId: poolId, ClientId: machineClientId })),
    idp.send(new DescribeUserPoolCommand({ UserPoolId: poolId })),
  ]);
  const domain = UserPool!.CustomDomain ?? `${UserPool!.Domain}.auth.${region}.amazoncognito.com`;
  const tokenResponse = await fetch(`https://${domain}/oauth2/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${Buffer.from(`${machineClientId}:${UserPoolClient!.ClientSecret}`).toString('base64')}`,
    },
    body: 'grant_type=client_credentials&scope=agent/invoke',
  });
  const machineAccessToken = ((await tokenResponse.json()) as { access_token: string })
    .access_token;

  // Developer-auth OpenID token for the same identity, linked the way the
  // Backend links it on a user's first request.
  const identity = cognitoIdentity();
  const userPoolLogin = `cognito-idp.${region}.amazonaws.com/${poolId}`;
  const { IdentityId } = await identity.send(
    new GetIdCommand({ IdentityPoolId: identityPoolId, Logins: { [userPoolLogin]: human.idToken } })
  );
  const { DeveloperProviderName } = await identity.send(
    new DescribeIdentityPoolCommand({ IdentityPoolId: identityPoolId })
  );
  const { Token } = await identity.send(
    new GetOpenIdTokenForDeveloperIdentityCommand({
      IdentityPoolId: identityPoolId,
      IdentityId,
      Logins: { [userPoolLogin]: human.idToken, [DeveloperProviderName!]: userSub },
      TokenDuration: 3600,
    })
  );

  return {
    region,
    base: `https://bedrock-agentcore.${region}.amazonaws.com/runtimes/${encodeURIComponent(
      process.env.AGENTCORE_RUNTIME_ARN!
    )}`,
    human,
    machine: { accessToken: machineAccessToken, idToken: Token! },
    userSub,
    identityId: IdentityId!,
    username,
  };
}

function jwtSub(token: string): string {
  return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString()).sub;
}

// ── Runtime calls ──────────────────────────────────────────────────────────

interface Reply {
  status: number;
  errorType: string;
  text: string;
}

async function post(
  endpoint: 'invocations' | 'commands' | 'stopruntimesession',
  caller: Caller,
  runtimeSessionId: string,
  body: unknown
): Promise<Reply> {
  const response = await fetch(`${env.base}/${endpoint}?qualifier=DEFAULT`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${caller.accessToken}`,
      'X-Amzn-Bedrock-AgentCore-Runtime-Custom-Id-Token': caller.idToken,
      'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': runtimeSessionId,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TURN_TIMEOUT_MS),
  });
  return {
    status: response.status,
    errorType: response.headers.get('x-amzn-errortype') ?? '',
    text: await response.text(),
  };
}

const warmup = (caller: Caller, runtimeSessionId: string) =>
  post('invocations', caller, runtimeSessionId, { warmup: true });

function turn(caller: Caller, runtimeSessionId: string, prompt: string, extra = {}) {
  const isMachine = caller === env.machine;
  return post('invocations', caller, runtimeSessionId, {
    prompt,
    storagePath: '/',
    ...(isMachine && { targetUserId: env.userSub, sessionType: 'event' }),
    ...extra,
  });
}

/** Platform 403: the runtime session is pinned to another identity. */
const pinnedElsewhere = (reply: Reply) =>
  reply.status === 403 && reply.errorType.startsWith('AccessDeniedException');

/** The container answered 403 (the platform wraps it as 424). */
const rejectedByContainer = (reply: Reply) => reply.status === 424 && reply.text.includes('(403)');

/**
 * A marker kept in the microVM's /tmp: equal values mean the same microVM.
 * `/commands` does not run a shell, so the script goes through `sh -c`.
 */
async function microVmMarker(caller: Caller, runtimeSessionId: string): Promise<string> {
  const script =
    '[ -f /tmp/pinning-it-marker ] || head -c 8 /dev/urandom | od -An -tx1 | tr -d " \\n" > /tmp/pinning-it-marker; cat /tmp/pinning-it-marker';
  const b64 = Buffer.from(script).toString('base64');
  // Right after a stop the session is still shutting down and answers 5xx.
  for (let attempt = 1; ; attempt++) {
    const reply = await post('commands', caller, runtimeSessionId, {
      command: `sh -c "echo ${b64} | base64 -d | sh"`,
      timeout: 20,
    });
    const marker = reply.text.match(/[0-9a-f]{16}/)?.[0];
    if (marker) return marker;
    if (reply.status < 500 || attempt >= 6) {
      throw new Error(
        `No marker from /commands (HTTP ${reply.status}): ${reply.text.slice(0, 200)}`
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 5_000));
  }
}

async function waitForNewMicroVm(
  caller: Caller,
  runtimeSessionId: string,
  previous: string
): Promise<boolean> {
  for (let attempt = 0; attempt < 8; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    if ((await microVmMarker(caller, runtimeSessionId)) !== previous) return true;
  }
  return false;
}

// ── data ───────────────────────────────────────────────────────────────────

const ddb = () => new DynamoDBClient({ region: env.region });
const sessionKey = (sessionId: string) => ({
  userId: { S: env.identityId },
  sessionId: { S: sessionId },
});

async function sessionRow(sessionId: string) {
  const { Item } = await ddb().send(
    new GetItemCommand({ TableName: process.env.SESSIONS_TABLE_NAME, Key: sessionKey(sessionId) })
  );
  return Item;
}

/** A lock held by a microVM that died: live lease, owner that will never release. */
async function writeGhostLock(sessionId: string): Promise<void> {
  await ddb().send(
    new UpdateItemCommand({
      TableName: process.env.SESSIONS_TABLE_NAME,
      Key: sessionKey(sessionId),
      UpdateExpression:
        'SET activeTurnOwner = :o, activeTurnRunner = :r, activeTurnLeaseUntil = :l, activeTurnStartedAt = :s',
      ExpressionAttributeValues: {
        ':o': { S: 'ghost' },
        ':r': { S: 'user' },
        ':l': { N: String(Date.now() + 120_000) },
        ':s': { S: new Date().toISOString() },
      },
    })
  );
}

async function clearLock(sessionId: string): Promise<void> {
  await ddb().send(
    new UpdateItemCommand({
      TableName: process.env.SESSIONS_TABLE_NAME,
      Key: sessionKey(sessionId),
      UpdateExpression:
        'REMOVE activeTurnOwner, activeTurnRunner, activeTurnLeaseUntil, activeTurnStartedAt',
    })
  );
}

async function historyLength(sessionId: string): Promise<number> {
  const { events } = await new BedrockAgentCoreClient({ region: env.region }).send(
    new ListEventsCommand({
      memoryId: process.env.AGENTCORE_MEMORY_ID,
      actorId: env.identityId,
      sessionId,
      includePayloads: false,
    })
  );
  return events?.length ?? 0;
}

// ── tests ──────────────────────────────────────────────────────────────────

const describeWithRuntime = describeIfEnv(REQUIRED, 'runtime session pinning');

describeWithRuntime('runtime session pinning (deployed Runtime)', () => {
  const conversation: SessionId = generateSessionId();
  const userSession = () => toRuntimeSessionId(conversation, 'user');
  const machineSession = () => toRuntimeSessionId(conversation, 'machine');

  beforeAll(async () => {
    env = await setUp();
  }, 60_000);

  afterAll(async () => {
    if (!env) return;
    await clearLock(conversation).catch(() => {});
    await cognitoIdp()
      .send(
        new AdminDeleteUserCommand({
          UserPoolId: process.env.COGNITO_USER_POOL_ID,
          Username: env.username,
        })
      )
      .catch(() => {});
  });

  test('the platform pins a runtime session to its first caller, even after Stop', async () => {
    const id = generateSessionId();
    expect((await warmup(env.human, id)).status).toBe(200);
    expect(pinnedElsewhere(await warmup(env.machine, id))).toBe(true);

    expect((await post('stopruntimesession', env.human, id, {})).status).toBe(200);
    expect(pinnedElsewhere(await warmup(env.machine, id))).toBe(true);
  });

  test('a runtime session kind that does not match the caller is rejected', async () => {
    const id = generateSessionId();
    expect(rejectedByContainer(await warmup(env.human, toRuntimeSessionId(id, 'machine')))).toBe(
      true
    );
    expect(rejectedByContainer(await warmup(env.machine, toRuntimeSessionId(id, 'user')))).toBe(
      true
    );
  });

  test('a conversation whose plain id is pinned to the machine user continues on <id>u', async () => {
    const id = generateSessionId();
    // Pins the plain id to the machine user, as triggers did before the split.
    await warmup(env.machine, id);
    expect(pinnedElsewhere(await warmup(env.human, id))).toBe(true);
    expect((await warmup(env.human, toRuntimeSessionId(id, 'user'))).status).toBe(200);
  });

  test(
    'automation and a human share one conversation through <id>m and <id>u',
    async () => {
      const automation = await turn(env.machine, machineSession(), 'Reply with exactly: OK');
      expect(automation.status).toBe(200);
      expect((await sessionRow(conversation))?.sessionType?.S).toBe('event');

      const before = await microVmMarker(env.human, userSession());
      const human = await turn(env.human, userSession(), 'Reply with exactly: OK');
      expect(human.status).toBe(200);
      // Same microVM across the turn: the user runtime session stays warm.
      expect(await microVmMarker(env.human, userSession())).toBe(before);

      // Both turns landed in the conversation's history.
      expect(await historyLength(conversation)).toBeGreaterThanOrEqual(4);
      expect((await sessionRow(conversation))?.activeTurnOwner).toBeUndefined();
    },
    TURN_TIMEOUT_MS * 2
  );

  test(
    'a turn held by another microVM is rejected, and a rejected machine session stops itself',
    async () => {
      await writeGhostLock(conversation);
      try {
        const human = await turn(env.human, userSession(), 'must not run');
        expect(human.status).toBe(200);
        expect(human.text).toContain('"serverTurnInProgressEvent"');

        const before = await microVmMarker(env.machine, machineSession());
        const machine = await turn(env.machine, machineSession(), 'must not run');
        expect(machine.text).toContain('"serverTurnInProgressEvent"');
        // Stopped: <id>m moves to a fresh microVM. The stop runs after the
        // response ends, so give it a moment to land.
        expect(await waitForNewMicroVm(env.machine, machineSession(), before)).toBe(true);
      } finally {
        await clearLock(conversation);
      }
    },
    TURN_TIMEOUT_MS
  );
});
