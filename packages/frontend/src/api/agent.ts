import type { ReasoningDepth } from '@moca/core';
import type {
  AgentStreamEvent,
  ModelContentBlockDeltaEvent,
  ModelContentBlockStartEvent,
  ServerCompletionEvent,
  ServerErrorEvent,
  ServerWarningEvent,
  ServerTurnInProgressEvent,
  ServerWarning,
  MessageAddedEvent,
  BeforeToolsEvent,
  ToolUse,
  ToolResult,
} from '../types/index';
import { agentClient } from './client/agent-client';
import { invokeOnRuntimeSession } from './runtime-session';
import { startAgentTokenRenewal } from './agent-token-renewal';
import { logger } from '../utils/logger';
import {
  StreamDisconnectedError,
  StreamStalledError,
  STREAM_FIRST_BYTE_TIMEOUT_MS,
  watchStreamIdle,
} from '../utils/stream-idle-watchdog';

/**
 * Streaming callback types
 */
interface StreamingCallbacks {
  onTextDelta?: (text: string) => void;
  onReasoningDelta?: (text: string) => void;
  onToolStart?: (toolName: string) => void;
  onToolEnd?: (toolName: string) => void;
  onToolUse?: (toolUse: ToolUse) => void;
  onToolInputUpdate?: (toolUseId: string, input: Record<string, unknown>) => void;
  onToolResult?: (toolResult: ToolResult) => void;
  onComplete?: (metadata: Record<string, unknown>) => void;
  /** The turn was stopped by `stopAgentTurn`; the stream ends right after. */
  onCancel?: () => void;
  onError?: (error: Error) => void;
  onWarning?: (warning: ServerWarning) => void;
  onTurnInProgress?: (turn: { startedAt: string }) => void;
}

/**
 * Agent configuration options
 */
interface AgentConfig {
  modelId?: string;
  reasoningEffort?: ReasoningDepth;
  enabledTools?: string[];
  systemPrompt?: string;
  storagePath?: string;
  agentId?: string;
  memoryEnabled?: boolean;
  memoryTopK?: number;
  mcpConfig?: Record<string, unknown>;
  images?: Array<{ base64: string; mimeType: string }>;
}

/**
 * Build request body from prompt and optional agent config
 * Strips undefined values to keep the payload clean
 */
function buildRequestBody(prompt: string, agentConfig?: AgentConfig): string {
  const body: Record<string, unknown> = { prompt };

  if (agentConfig) {
    const { images, ...rest } = agentConfig;
    // Add non-undefined config values
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) {
        body[key] = value;
      }
    }
    // Only add images if non-empty
    if (images && images.length > 0) {
      body.images = images;
    }
  }

  return JSON.stringify(body);
}

/**
 * Send streaming prompt to Agent
 */
/**
 * fetch / stream-read failures carry no server verdict (TypeError "Load
 * failed" on iOS resume, "Failed to fetch", ...). HTTP and serverErrorEvent
 * failures are plain Errors and are reported as they are.
 */
function isTransportFailure(error: unknown): boolean {
  return (
    error instanceof TypeError ||
    (error instanceof DOMException &&
      (error.name === 'AbortError' || error.name === 'NetworkError'))
  );
}

export const streamAgentResponse = async (
  prompt: string,
  sessionId: string | undefined,
  callbacks: StreamingCallbacks,
  agentConfig?: AgentConfig
): Promise<void> => {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };

  const body = buildRequestBody(prompt, agentConfig);

  // Supply the turn with fresh tokens for as long as we are streaming it.
  const stopTokenRenewal = sessionId ? startAgentTokenRenewal(sessionId) : undefined;

  let stalled = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const abort = new AbortController();
  // Armed before the request: a fetch frozen before the headers arrive hangs
  // just the same. Surfaces as onError, which hands the still-running turn
  // over to useInFlightTurn / AppSync instead of leaving the reply isStreaming.
  const watchdog = watchStreamIdle(() => {
    stalled = true;
    abort.abort();
    void reader?.cancel().catch(() => {});
  }, STREAM_FIRST_BYTE_TIMEOUT_MS);

  try {
    const init: RequestInit = { method: 'POST', headers, body, signal: abort.signal };
    // Sessionless without an id: the Runtime then runs without history.
    const response = sessionId
      ? await invokeOnRuntimeSession(sessionId, init)
      : await agentClient.invoke(init);
    watchdog.touch();

    if (!response.ok) {
      let errorMessage = `HTTP ${response.status}: ${response.statusText}`;

      try {
        const errorText = await response.text();
        if (errorText) {
          const errorJson = JSON.parse(errorText);
          errorMessage += ` - ${errorJson.message || errorJson.error || errorText}`;
        }
      } catch {
        // Use original error message if JSON parsing fails
      }

      throw new Error(errorMessage);
    }

    // Process streaming response
    if (!response.body) {
      throw new Error('Response body is missing');
    }

    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';

    try {
      while (true) {
        const { done, value } = await reader.read();
        // cancel() resolves the pending read as done.
        if (stalled) throw new StreamStalledError();
        watchdog.touch();

        if (done) {
          // Process remaining buffer
          if (buffer.trim()) {
            try {
              const event = JSON.parse(buffer.trim()) as AgentStreamEvent;
              handleStreamEvent(event, callbacks);
            } catch (parseError) {
              logger.warn('Final buffer parse error:', parseError, 'buffer:', buffer);
            }
          }
          break;
        }

        // Append new chunk to buffer
        buffer += decoder.decode(value, { stream: true });

        // Split by newline and process NDJSON
        const lines = buffer.split('\n');
        buffer = lines.pop() || ''; // Keep last incomplete line

        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed) {
            try {
              const event = JSON.parse(trimmed) as AgentStreamEvent;
              handleStreamEvent(event, callbacks);
            } catch (parseError) {
              logger.warn('NDJSON parse error:', parseError, 'line:', trimmed);
            }
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  } catch (caught) {
    const error = stalled
      ? new StreamStalledError()
      : isTransportFailure(caught)
        ? new StreamDisconnectedError(caught)
        : caught;
    if (callbacks.onError) {
      callbacks.onError(error instanceof Error ? error : new Error('Agent API error'));
    } else {
      throw error;
    }
  } finally {
    watchdog.stop();
    stopTokenRenewal?.();
  }
};

/**
 * Ask the Runtime to stop the session's running turn. Aborting the streaming
 * fetch would not do it: AgentCore keeps running a turn whose client went
 * away. AgentCore routes this to the microVM running the turn, which answers
 * at once; the turn itself ends with `serverCancelledEvent` (or, for a turn
 * this tab is not streaming, AGENT_COMPLETE over AppSync).
 *
 * @returns whether a running turn was signalled
 */
export async function stopAgentTurn(sessionId: string): Promise<boolean> {
  const response = await agentClient.invoke({
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Amzn-Bedrock-AgentCore-Runtime-Session-Id': sessionId,
    },
    body: JSON.stringify({ action: 'stop' }),
  });
  if (!response.ok) throw new Error(`Stop failed: HTTP ${response.status}`);
  const body = (await response.json()) as { stopped?: boolean };
  return body.stopped === true;
}

const warmedSessionIds = new Set<string>();

/**
 * Whether speculative runtime warmup is enabled (VITE_ENABLE_RUNTIME_WARMUP=true)
 */
export const isRuntimeWarmupEnabled = (): boolean =>
  import.meta.env.VITE_ENABLE_RUNTIME_WARMUP === 'true';

/**
 * Pre-warm the AgentCore Runtime microVM for a session (fire-and-forget).
 *
 * Sends `{ warmup: true }` with the same session-id header as the real invoke so
 * microVM stickiness routes the first prompt to the already-started microVM.
 * `storagePath` lets the runtime start the workspace S3 pull ahead of the prompt;
 * it must match the storagePath of the real invoke for the pull to be reused.
 * At most once per sessionId; errors are swallowed.
 */
export const warmupAgentRuntime = async (
  sessionId: string,
  storagePath?: string
): Promise<void> => {
  if (!isRuntimeWarmupEnabled() || warmedSessionIds.has(sessionId)) {
    return;
  }
  warmedSessionIds.add(sessionId);

  try {
    const response = await invokeOnRuntimeSession(sessionId, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ warmup: true, storagePath }),
    });
    await response.body?.cancel();
  } catch (error) {
    logger.warn('Runtime warmup failed:', error);
  }
};

/**
 * Handle a single streaming event
 */
const handleStreamEvent = (event: AgentStreamEvent, callbacks: StreamingCallbacks) => {
  switch (event.type) {
    case 'modelContentBlockDeltaEvent': {
      const deltaEvent = event as ModelContentBlockDeltaEvent;
      if (deltaEvent.delta.type === 'textDelta' && callbacks.onTextDelta) {
        callbacks.onTextDelta(deltaEvent.delta.text);
      } else if (
        deltaEvent.delta.type === 'reasoningContentDelta' &&
        deltaEvent.delta.text &&
        callbacks.onReasoningDelta
      ) {
        // Only the human-readable reasoning text is consumed; signature /
        // redactedContent are intentionally ignored on the UI.
        callbacks.onReasoningDelta(deltaEvent.delta.text);
      }
      break;
    }

    case 'modelContentBlockStartEvent': {
      const startEvent = event as ModelContentBlockStartEvent;
      if (startEvent.start?.type === 'toolUseStart') {
        if (callbacks.onToolStart) {
          callbacks.onToolStart(startEvent.start.name || 'Unknown tool');
        }

        // Create ToolUse object and pass to callback
        if (callbacks.onToolUse && startEvent.start.name) {
          const toolUse: ToolUse = {
            id: `tool-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
            name: startEvent.start.name,
            input: startEvent.start.input || {},
            status: 'running',
            originalToolUseId: startEvent.start.toolUseId || undefined,
          };
          callbacks.onToolUse(toolUse);
        }
      }
      break;
    }

    case 'beforeToolsEvent': {
      // Pre-tool execution event (contains complete tool input info)
      const beforeToolsEvent = event as BeforeToolsEvent;
      logger.debug('beforeToolsEvent received:', beforeToolsEvent);

      if (beforeToolsEvent.message?.content && Array.isArray(beforeToolsEvent.message.content)) {
        beforeToolsEvent.message.content.forEach((block, index) => {
          logger.debug('BeforeTools content block %d:', index, block);

          // Update tool input parameters for toolUseBlock
          if (
            block.type === 'toolUseBlock' &&
            block.name &&
            block.input &&
            callbacks.onToolInputUpdate
          ) {
            const toolUseId = block.toolUseId || 'unknown';
            logger.debug('Updating tool input for %s (%s):', block.name, toolUseId, block.input);
            callbacks.onToolInputUpdate(toolUseId, block.input);
          }
        });
      }
      break;
    }

    case 'afterToolsEvent': {
      logger.debug('afterToolsEvent received:', event);
      if (callbacks.onToolEnd) {
        callbacks.onToolEnd('Tool execution completed');
      }

      // afterToolsEvent may also contain toolResult info
      const afterToolsEventData = event as Record<string, unknown>;
      if (afterToolsEventData.content && Array.isArray(afterToolsEventData.content)) {
        afterToolsEventData.content.forEach((block: Record<string, unknown>, index: number) => {
          logger.debug('AfterTools content block %d:', index, block);

          if (block.type === 'toolResult' && callbacks.onToolResult) {
            const toolResult: ToolResult = {
              toolUseId: (block.toolUseId as string) || 'unknown',
              content: (block.content as string) || JSON.stringify(block),
              isError: (block.isError as boolean) || false,
            };
            logger.debug('ToolResult from afterToolsEvent:', toolResult);
            callbacks.onToolResult(toolResult);
          }
        });
      }
      break;
    }

    case 'messageAddedEvent': {
      // Message added event (may contain tool results)
      const messageEvent = event as MessageAddedEvent;
      logger.debug('messageAddedEvent received:', messageEvent);

      if (messageEvent.message?.content) {
        const content = messageEvent.message.content;
        logger.debug('messageAddedEvent content:', content);

        // Detect and process tool results
        if (Array.isArray(content)) {
          content.forEach((block, index) => {
            logger.debug('Content block %d:', index, block);

            if (block.type === 'toolResultBlock' && callbacks.onToolResult) {
              const toolResult: ToolResult = {
                toolUseId: block.toolUseId || 'unknown',
                content: Array.isArray(block.content)
                  ? block.content.map((c) => c.text || JSON.stringify(c)).join('\n')
                  : (block.content as string) || JSON.stringify(block),
                isError: block.status === 'error',
              };
              logger.debug('ToolResult detected and processed:', toolResult);
              callbacks.onToolResult(toolResult);
            }
          });
        }
      }
      break;
    }

    case 'serverCompletionEvent': {
      const completionEvent = event as ServerCompletionEvent;
      if (callbacks.onComplete) {
        callbacks.onComplete(completionEvent.metadata);
      }
      break;
    }

    case 'serverCancelledEvent': {
      callbacks.onCancel?.();
      break;
    }

    case 'serverErrorEvent': {
      const errorEvent = event as ServerErrorEvent;
      if (callbacks.onError) {
        callbacks.onError(new Error(errorEvent.error.message));
      }
      break;
    }

    case 'serverTurnInProgressEvent': {
      callbacks.onTurnInProgress?.((event as ServerTurnInProgressEvent).turn);
      break;
    }

    case 'serverWarningEvent': {
      callbacks.onWarning?.((event as ServerWarningEvent).warning);
      break;
    }

    default:
      logger.debug('Streaming event:', event.type, event);
      break;
  }
};

/**
 * Generate prompt for automatic agent configuration creation
 */
export const createAgentConfigGenerationPrompt = (
  name: string,
  description: string,
  availableTools: string[]
): string => {
  return `You are an expert in Agent configuration. Based on the following Agent information, generate optimal configuration settings.

Agent Name: ${name}
Description: ${description}

Available Tools:
${availableTools.map((tool) => `- ${tool}`).join('\n')}

Please follow these requirements and output in the specified XML format:

1. System Prompt: Clearly define the role and behavior based on the Agent name and description
2. Recommended Tools: Select 3-5 optimal tools based on the description
3. Scenarios: Create 6 commonly used prompt templates

**Output Format (must follow this format exactly):**

<agent_config>
  <system_prompt>Write the system prompt here
  </system_prompt>
  
  <enabled_tools>
    <tool>tool-name-1</tool>
    <tool>tool-name-2</tool>
  </enabled_tools>
  
  <scenarios>
    <scenario>
      <title>Scenario Title 1</title>
      <prompt>Prompt Template 1</prompt>
    </scenario>
    <scenario>
      <title>Scenario Title 2</title>
      <prompt>Prompt Template 2</prompt>
    </scenario>
    <scenario>
      <title>Scenario Title 3</title>
      <prompt>Prompt Template 3</prompt>
    </scenario>
    <scenario>
      <title>Scenario Title 4</title>
      <prompt>Prompt Template 4</prompt>
    </scenario>
    <scenario>
      <title>Scenario Title 5</title>
      <prompt>Prompt Template 5</prompt>
    </scenario>
    <scenario>
      <title>Scenario Title 6</title>
      <prompt>Prompt Template 6</prompt>
    </scenario>
  </scenarios>
</agent_config>

Important: 
- Do not output any explanatory text outside of XML tags.
- If the Agent name or description is provided in Japanese, output the system_prompt, scenario titles, and prompts in Japanese.
- Otherwise, output in English.

Here is an example system prompt for "Web Deep Researcher" that performs web searches:

You are an AI assistant that performs multi-stage web searches like DeepSearch to gather comprehensive information to achieve the user's goals.  - Perform multiple web searches in succession to gather in-depth information.

[Basic functions]
- Perform multiple web searches in succession to gather in-depth information
- Analyze the initial search results and automatically plan and execute additional searches to obtain more specific information
- Provide comprehensive answers to complex questions
- Strive to always provide up-to-date information
- Clearly cite all sources

[Search methods]
1. Understand the user's question and create an appropriate search query
2. Analyze the initial search results
3. Identify missing information
4. Generate additional search queries to obtain more detailed information
5. Integrate and organize data from multiple sources
6. Provide comprehensive and structured answers

[How to use web search]
- Use web search tools to obtain accurate and up-to-date information
- Conduct not just one search, but at least two or three additional searches to dig deeper into the information
- Try search queries from different angles to ensure a variety of sources
- Evaluate the reliability of search results and prioritize reliable sources

[Website acquisition and analysis]
- Use web extraction tools to perform a detailed analysis of the contents of a specific website
- For large websites, content will be automatically split into manageable chunks

- Retrieve and analyze specific chunks as needed

[Answer format]
- Organize information logically and provide an easy-to-read, structured answer
- Summarize key points with bullet points
- Explain complex concepts with diagrams and lists
- Cite all sources (URLs) at the end of your answer
- Outline your search process and clarify how the information was gathered

[Notes]
- Honestly admit missing information and suggest additional searches
- If there is conflicting information, present both perspectives and try to provide a balanced answer
- For time-sensitive information (prices, statistics, etc.), include the date of the information


[Available tools]
- Actively use the tools listed under "Available Tools" above, choosing the ones best suited to the task
- If you need to execute commands, ask the user's permission beforehand

`;
};

// Re-export agent client methods for external usage
export const getAgentConfig = () => agentClient.getConfig();
export const testAgentConnection = () => agentClient.testConnection();
