/**
 * Codec between Strands SDK `ContentBlock` instances and the agent's
 * AgentCore Memory wire format.
 *
 * Why this exists
 * ---------------
 * `@strands-agents/sdk@>=1.0` `ContentBlock` classes (`TextBlock`,
 * `ToolUseBlock`, `ToolResultBlock`, ...) define a `toJSON()` that emits
 * the **Bedrock Converse API native shape** (`{ toolUse: {...} }`,
 * `{ toolResult: {...} }`) and **drops the `type` discriminator**. Calling
 * `JSON.stringify(content)` on a Strands `Message.content` therefore
 * produces blobs without `block.type`, which breaks both the agent's own
 * read-back path and the backend's `convertToMessageContents` (since both
 * dispatch on `type`).
 *
 * The codec here defends against that by:
 *
 *   - Building wire blocks **field by field** instead of relying on
 *     `toJSON()`, so the discriminator is always present.
 *   - Using an exhaustive `switch` that bottoms out on a `never` check —
 *     if SDK adds a new `*Block` subclass, the build fails.
 *   - Pulling field types from SDK classes (see
 *     `content-block-codec.types.ts`) so renamed fields surface as type
 *     errors at the boundary.
 *
 * The reverse path (`wireToContentBlock`) restores SDK class instances so
 * the resulting `Message[]` can be passed to `new Agent({ messages })`.
 */

import {
  TextBlock,
  ToolUseBlock,
  ToolResultBlock,
  ImageBlock,
  ReasoningBlock,
  InjectedBlock,
  SummaryBlock,
  UnknownBlock,
  toolResultContentFromData,
  type ContentBlock,
  type ToolResultContent,
} from '@strands-agents/sdk';

import { logger } from '../logger/index.js';
import { toolResultImagePlaceholder } from './tool-result-image.js';
import type {
  WireContentBlock,
  WireImageBlock,
  WireInjectedBlock,
  WireReasoningBlock,
  WireSummaryBlock,
  WireTextBlock,
  WireToolResultBlock,
  WireToolUseBlock,
  WireUnknownBlock,
} from './content-block-codec.types.js';

// ---------------------------------------------------------------------------
// SDK → wire
// ---------------------------------------------------------------------------

/**
 * Swap images a tool returned for text placeholders.
 *
 * Such an image is for the model's current turn only. Its base64 would
 * otherwise be replayed on every later turn, be too large for an AppSync
 * event, and break a session continued on a model that rejects images in tool
 * results.
 *
 * A non-array is passed through: this boundary has always serialised whatever
 * shape it was handed, and throwing here would lose the message.
 */
function withoutToolResultImages(content: ToolResultContent[]): unknown {
  if (!Array.isArray(content)) return content;
  return content.map((entry) =>
    entry?.type === 'imageBlock' ? toolResultImagePlaceholder(entry) : entry
  );
}

/**
 * Convert a SDK `ContentBlock` instance to its wire representation.
 *
 * Field access (`block.text`, `block.name`, ...) is type-checked against
 * the live SDK declarations, so a SDK rename is caught at compile time.
 *
 * @throws if the SDK introduces a new `ContentBlock` subclass we haven't
 * covered. The `never` assertion in the `default` branch ensures the
 * TypeScript compiler refuses to build until this file is updated.
 */
export function contentBlockToWire(block: ContentBlock): WireContentBlock {
  switch (block.type) {
    case 'textBlock': {
      const wire: WireTextBlock = { type: 'textBlock', text: block.text };
      return wire;
    }

    case 'toolUseBlock': {
      const wire: WireToolUseBlock = {
        type: 'toolUseBlock',
        name: block.name,
        toolUseId: block.toolUseId,
        input: block.input,
      };
      // Preserve reasoningSignature only when present; SDK marks it optional.
      if (block.reasoningSignature !== undefined) {
        wire.reasoningSignature = block.reasoningSignature;
      }
      return wire;
    }

    case 'toolResultBlock': {
      const wire: WireToolResultBlock = {
        type: 'toolResultBlock',
        toolUseId: block.toolUseId,
        status: block.status,
        // `ToolResultContent` may carry non-serialisable fields (e.g. a
        // raw `Error` on `block.error`). We strip those by JSON-cycling
        // through `JSON.parse(JSON.stringify(...))`, which is safe because
        // the SDK's own `toJSON()` already projects each `ToolResultContent`
        // entry into a plain object.
        content: JSON.parse(JSON.stringify(withoutToolResultImages(block.content))),
      };
      return wire;
    }

    case 'imageBlock': {
      // ImageBlock.source.bytes is a Uint8Array. The backend cannot import
      // SDK classes, so we always serialise to base64 here regardless of
      // what shape SDK's own toJSON() chooses.
      const sourceBytes = (block as unknown as { source?: { bytes?: Uint8Array } }).source?.bytes;
      const base64 = sourceBytes ? Buffer.from(sourceBytes).toString('base64') : '';
      // Default to 'png' when SDK leaves `format` undefined — Bedrock requires
      // a concrete format on the wire and historical S3-uploaded images were
      // serialised with this default.
      const wire: WireImageBlock = {
        type: 'imageBlock',
        format: (block.format ?? 'png') as WireImageBlock['format'],
        base64,
      };
      return wire;
    }

    case 'reasoningBlock': {
      // Structured projection (NOT a passthrough spread): redactedContent is a
      // Uint8Array and would be corrupted by JSON.stringify. Encode it as base64
      // — mirrors the imageBlock byte handling above.
      const reasoning = block as {
        text?: string;
        signature?: string;
        redactedContent?: Uint8Array;
      };
      const wire: WireReasoningBlock = { type: 'reasoningBlock' };
      if (reasoning.text !== undefined) {
        wire.text = reasoning.text;
      }
      if (reasoning.signature !== undefined) {
        wire.signature = reasoning.signature;
      }
      if (reasoning.redactedContent && reasoning.redactedContent.length > 0) {
        wire.redactedContentBase64 = Buffer.from(reasoning.redactedContent).toString('base64');
      }
      return wire;
    }

    case 'injectedBlock': {
      const wire: WireInjectedBlock = {
        type: 'injectedBlock',
        text: block.injected.text,
        source: block.injected.source,
      };
      return wire;
    }

    case 'summaryBlock': {
      const wire: WireSummaryBlock = { type: 'summaryBlock', text: block.text };
      if (block.provider !== undefined) {
        wire.provider = block.provider;
      }
      if (block.signature !== undefined) {
        wire.signature = block.signature;
      }
      return wire;
    }

    case 'unknownBlock': {
      const wire: WireUnknownBlock = { type: 'unknownBlock', data: block.data };
      return wire;
    }

    case 'cachePointBlock':
    case 'guardContentBlock':
    case 'videoBlock':
    case 'audioBlock':
    case 'documentBlock':
    case 'citationsBlock': {
      // No structured wire shape needed yet; preserve every enumerable
      // property the SDK class exposes so the read-back path can attempt
      // best-effort restoration. We deliberately spread `block` instead of
      // calling `block.toJSON()` because the latter strips `type`.
      return { ...(block as unknown as Record<string, unknown>), type: block.type };
    }

    default: {
      // Compile-time exhaustiveness: if SDK adds a new ContentBlock subtype,
      // `block` here will not be `never` and `tsc` will fail.
      const _exhaustive: never = block;
      throw new Error(
        `contentBlockToWire: unhandled ContentBlock at runtime: ${JSON.stringify(_exhaustive)}`
      );
    }
  }
}

// ---------------------------------------------------------------------------
// wire → SDK
// ---------------------------------------------------------------------------

/**
 * Rehydrate the persisted `ToolResultBlock.content` (a plain-JSON projection)
 * into SDK `ToolResultContent` instances.
 *
 * The wire shape uses the Bedrock-native key form (`{ text }`, `{ json }`,
 * `{ image }`, …) which `toolResultContentFromData` understands. Anything
 * unrecognised is downgraded to a `TextBlock` so a single malformed entry can
 * never produce a `ToolResultBlock` with empty/invalid inner content (Bedrock
 * rejects a `toolResult` whose `content` is missing or empty).
 */
function restoreToolResultContent(rawContent: unknown): ToolResultContent[] {
  const entries = Array.isArray(rawContent) ? rawContent : [];
  const restored: ToolResultContent[] = [];

  for (const entry of entries) {
    try {
      restored.push(toolResultContentFromData(entry as never));
    } catch {
      // Unknown / legacy shape — fall back to a stringified text block so the
      // result still carries content rather than dropping out entirely.
      const text =
        entry && typeof entry === 'object' && 'text' in entry
          ? String((entry as { text: unknown }).text)
          : JSON.stringify(entry);
      restored.push(new TextBlock(text) as unknown as ToolResultContent);
      logger.warn(
        { entry },
        'restoreToolResultContent: unrecognised toolResult content entry, coerced to TextBlock'
      );
    }
  }

  // Never return an empty array — Bedrock rejects a toolResult with no content.
  if (restored.length === 0) {
    restored.push(new TextBlock(' ') as unknown as ToolResultContent);
  }

  return restored;
}

/**
 * Restore a wire block back into a SDK `ContentBlock` instance suitable
 * for passing into `new Agent({ messages })`.
 *
 * Unknown wire types fall back to a placeholder `TextBlock(' ')` rather
 * than throwing, because conversation history may legitimately contain
 * blocks the agent did not produce (e.g. saved by a previous SDK version
 * that emitted a now-removed type).
 */
export function wireToContentBlock(wire: WireContentBlock): ContentBlock {
  switch (wire.type) {
    case 'textBlock':
      return new TextBlock(wire.text);

    case 'toolUseBlock':
      return new ToolUseBlock({
        name: wire.name,
        toolUseId: wire.toolUseId,
        input: wire.input,
        ...(wire.reasoningSignature !== undefined
          ? { reasoningSignature: wire.reasoningSignature }
          : {}),
      });

    case 'toolResultBlock':
      return new ToolResultBlock({
        toolUseId: wire.toolUseId,
        status: wire.status,
        // The inner content was persisted as a plain-JSON projection. It MUST be
        // rehydrated into SDK content-block instances (TextBlock/JsonBlock/…) via
        // `toolResultContentFromData` — `new ToolResultBlock` assigns `content`
        // verbatim without normalising it. If left as plain objects, the blocks
        // lack both a `.type` discriminator and a `.toJSON()` method, which breaks
        // two downstream paths on the NEXT turn (when this restored message is
        // re-sent):
        //   1. BedrockModel._formatContentBlock switches on `content.type`; plain
        //      objects match no case, the inner content becomes empty, and Bedrock
        //      rejects the request with "Invalid 'messages': missing field `content`".
        //   2. Message.toJSON()/telemetry call `block.toJSON()`, throwing
        //      "block.toJSON is not a function".
        content: restoreToolResultContent(wire.content),
      });

    case 'imageBlock': {
      const bytes = wire.base64
        ? new Uint8Array(Buffer.from(wire.base64, 'base64'))
        : new Uint8Array();
      return new ImageBlock({ format: wire.format, source: { bytes } });
    }

    case 'reasoningBlock': {
      // Rebuild a real SDK ReasoningBlock instance (not a plain cast) so that
      // BedrockModel._formatContentBlock sees `reasoningText`/`redactedContent`
      // on re-send and does not throw "reasoning content format incorrect".
      // redactedContent is decoded from base64 back to a Uint8Array.
      const data: { text?: string; signature?: string; redactedContent?: Uint8Array } = {};
      if (wire.text !== undefined) {
        data.text = wire.text;
      }
      if (wire.signature !== undefined) {
        data.signature = wire.signature;
      }
      if (wire.redactedContentBase64) {
        data.redactedContent = new Uint8Array(Buffer.from(wire.redactedContentBase64, 'base64'));
      }
      return new ReasoningBlock(data);
    }

    case 'injectedBlock':
      return new InjectedBlock({ text: wire.text, source: wire.source });

    case 'summaryBlock':
      return new SummaryBlock({
        text: wire.text,
        ...(wire.provider !== undefined ? { provider: wire.provider } : {}),
        ...(wire.signature !== undefined ? { signature: wire.signature } : {}),
      });

    case 'unknownBlock':
      return new UnknownBlock(wire.data);

    case 'cachePointBlock':
    case 'guardContentBlock':
    case 'videoBlock':
    case 'audioBlock':
    case 'documentBlock':
    case 'citationsBlock':
      // Pass-through blocks: cast to `ContentBlock`. Strands SDK accepts
      // plain `MessageData` shape inside `new Agent({ messages })`, and
      // the agent loop's internal `contentBlockFromData` will reconstruct
      // a class instance if needed for downstream model providers.
      return wire as unknown as ContentBlock;

    default: {
      logger.warn(
        { wire },
        'wireToContentBlock: unknown wire content block type, falling back to empty TextBlock'
      );
      return new TextBlock(' ');
    }
  }
}
