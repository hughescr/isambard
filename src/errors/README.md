# Isambard Error Hierarchy

Centralized error classes for all Isambard operations. All errors extend `IsambardError` which provides a consistent API with typed error codes and contextual data.

## Error Hierarchy

```mermaid
classDiagram
    Error <|-- IsambardError
    IsambardError <|-- StorageError
    IsambardError <|-- DiscordError
    IsambardError <|-- PathSecurityError
    IsambardError <|-- InvariantViolationError
    IsambardError <|-- MediaProcessingError
    IsambardError <|-- ConfigValidationError
    IsambardError <|-- BrowserError

    BrowserError <|-- BrowserNavigateTimeoutError

    StorageError <|-- ItemNotFoundError
    StorageError <|-- ValidationError
    StorageError <|-- DynamoTimeoutError
    StorageError <|-- ContactNotFoundError
    StorageError <|-- ContactLastIdentifierError
    StorageError <|-- ContactNoIdentifiersError
    StorageError <|-- BatchWriteExhaustedError
    StorageError <|-- ConsumedCapacityMissingError
    StorageError <|-- MemoryAccessRepairConflictError
    StorageError <|-- DatabaseOpenRefusedError
    StorageError <|-- SchemaCopyExistsError
    StorageError <|-- TransactionRollbackFailedError
    StorageError <|-- VectorIndexError

    VectorIndexError <|-- VectorIndexClosedError
    VectorIndexError <|-- VectorIndexUnavailableError
    VectorIndexError <|-- VectorCrossCheckError


    DiscordError <|-- ChannelNotFoundByIdError
    DiscordError <|-- ChannelNotAccessibleError
    DiscordError <|-- MessageFetchError
    DiscordError <|-- InvalidSnowflakeError
    DiscordError <|-- InvalidDeliveryTokenError
    DiscordError <|-- ChannelRegistryError
    DiscordError <|-- PresenceError

    ChannelRegistryError <|-- ChannelNotFoundByNameError
    ChannelRegistryError <|-- AmbiguousChannelError
    ChannelRegistryError <|-- WellKnownChannelNotFoundError

    PresenceError <|-- StatusGenerationError

    IsambardError <|-- EmailError
    EmailError <|-- ClassifierError
    EmailError <|-- EmailProcessingError
    EmailError <|-- EmailPreviewError
    EmailError <|-- ApprovedDraftChangedError
    EmailError <|-- WildDuckError
    WildDuckError <|-- WildDuckAuthError

    IsambardError <|-- BskyError
    BskyError <|-- BskyAuthError
    BskyError <|-- BskyRateLimitError
    BskyError <|-- BskyValidationError

    IsambardError <|-- CaldavError
    CaldavError <|-- CaldavAuthError
    CaldavError <|-- CaldavFetchError
    CaldavError <|-- CaldavTimeoutError
    CaldavError <|-- AmbiguousCalendarMatchError

    IsambardError <|-- ZoteroError
    ZoteroError <|-- ZoteroAuthError
    ZoteroError <|-- ZoteroNotFoundError
    ZoteroError <|-- ZoteroVersionConflictError
    ZoteroError <|-- ZoteroRateLimitError
    ZoteroError <|-- ZoteroServerError
    ZoteroError <|-- ZoteroQuotaError
    ZoteroError <|-- ZoteroFileError
    ZoteroError <|-- ZoteroUrlFetchError
    ZoteroError <|-- ZoteroMetadataError

    IsambardError <|-- MemoryVecError
    MemoryVecError <|-- ModelFileNotFoundError
    MemoryVecError <|-- IncompatibleLlamaCppError
    MemoryVecError <|-- EmbedderClosedError

    class IsambardError {
        +code: ErrorCode
        +context?: Record~string, unknown~
    }

    class StorageError {
        +code: ErrorCode
        +context?: Record~string, unknown~
    }

    class DiscordError {
        +code: ErrorCode
        +context?: Record~string, unknown~
    }

    class ChannelRegistryError {
        +code: ErrorCode
        +context?: Record~string, unknown~
    }

    class PresenceError {
        +code: ErrorCode
        +context?: Record~string, unknown~
    }

    class EmailError {
        +code: ErrorCode
        +context?: Record~string, unknown~
    }

    class WildDuckError {
        +code: ErrorCode
        +context?: WildDuckErrorContext
    }

    class BskyError {
        +code: ErrorCode
        +context?: Record~string, unknown~
    }

    class CaldavError {
        +code: ErrorCode
        +context?: Record~string, unknown~
    }

    class ZoteroError {
        +code: ErrorCode
        +context?: Record~string, unknown~
    }

    class ZoteroRateLimitError {
        +retryAfterMs: number
        +overBudget: boolean
    }

    class ZoteroFileError {
        +reason: ZoteroFileErrorReason
    }

    class VectorIndexError {
        +code: ErrorCode
        +context?: Record~string, unknown~
    }

    class MemoryVecError {
        +code: ErrorCode
        +context?: Record~string, unknown~
    }

    class BrowserError {
        +code: ErrorCode
        +context?: Record~string, unknown~
    }

    class MediaProcessingError {
        +operation: string
        +detail?: string
    }

    class ConfigValidationError {
        +validationErrors: Array
    }

    class BatchWriteExhaustedError {
        +remainingCount: number
        +maxRetries: number
        +operation: string
    }
```

> **Note:** All error classes are defined in `src/errors/` (e.g., email errors in `src/errors/email.ts`, Bluesky errors in `src/errors/bsky.ts`, CalDAV errors in `src/errors/caldav.ts`, Zotero errors in `src/errors/zotero.ts`, media/path errors in `src/errors/utils.ts`, config errors in `src/errors/config.ts`, browser errors in `src/errors/browser.ts`, memory-vec embedding errors in `src/errors/memory-vec.ts`, vector index errors in `src/errors/vector-index.ts`) and exported from the `@/errors` barrel. Integration barrels (e.g., `@/integrations/email`, `@/storage`) re-export them for convenience.

## When to Create vs Reuse Errors

### Reuse an Existing Error When:
- The error represents the **same semantic failure**
- The error context data structure is identical or compatible
- Example: "Resource not found by ID" → use `ItemNotFoundError`

### Create a New Error When:
- You have a **new failure mode** requiring distinct catch-block handling
- The error requires **different context data** for debugging
- The error represents a **different recovery strategy**
- Example: "Channel not found by name" vs "Channel not found by ID" → separate errors with different context types

### Extension Guidelines:
1. **Always extend the nearest semantic parent**, not `IsambardError` directly
   - Storage operations → extend `StorageError`
   - Discord operations → extend `DiscordError`
   - Channel operations → extend `ChannelRegistryError`
   - Email operations → extend `EmailError`
   - Bluesky operations → extend `BskyError`
   - CalDAV operations → extend `CaldavError`
   - Zotero library, file and metadata operations → extend `ZoteroError`
   - Browser automation → extend `BrowserError`
   - Vector index operations (SQLite-backed semantic search) → extend `VectorIndexError`
   - Media processing (video, audio, image conversion) → extend `MediaProcessingError` (extends `IsambardError` directly — media is cross-cutting, not a domain service)
   - Configuration validation → extend `ConfigValidationError` (extends `IsambardError` directly — fatal startup errors)
   - Embedding-library operations (memory-vec) → extend `MemoryVecError` (extends `IsambardError` directly — the bundled embedding library is a cross-cutting ML runtime concern, not a storage operation)
2. **Use intermediate base classes** for logical groupings (e.g., `WildDuckError` under `EmailError`, `CaldavError` under `IsambardError`)
3. **Preserve the hierarchy** to enable broad catch blocks when appropriate

## Naming Conventions

### Error Classes
- **Always** end with `Error` (e.g., `ContactNotFoundError`)
- Use descriptive names reflecting the failure mode
- Keep names concise but clear

### Error Codes
- Use `SCREAMING_SNAKE_CASE` (e.g., `CONTACT_NOT_FOUND`)
- Match the error class semantics
- Defined in `ErrorCode` enum in `codes.ts`

### Context Data
- Typed via `declare public readonly context:` narrowing
- Structure should aid debugging and recovery
- Avoid sensitive data (credentials, tokens, etc.)

## Context Pattern

Error classes use TypeScript's `declare` keyword to narrow the `context` type for type-safe access to error-specific data.

### Example: Creating a New Error

```typescript
// In src/errors/storage.ts (or appropriate module)

/**
 * Error thrown when a database connection pool is exhausted.
 */
export class ConnectionPoolExhaustedError extends StorageError {
    // Narrow the context type for this error
    declare public readonly context: {
        poolSize: number;
        activeConnections: number;
        queuedRequests: number;
    };

    constructor(poolSize: number, activeConnections: number, queuedRequests: number) {
        super(
            `Connection pool exhausted: ${activeConnections}/${poolSize} in use, ${queuedRequests} queued`,
            ErrorCode.CONNECTION_POOL_EXHAUSTED,
            { poolSize, activeConnections, queuedRequests }
        );
        this.name = 'ConnectionPoolExhaustedError';
    }
}
```

### Using the Error

```typescript
import { ConnectionPoolExhaustedError, ErrorCode } from '@/errors';

try {
    await database.query(sql);
} catch (error) {
    if (error instanceof ConnectionPoolExhaustedError) {
        // TypeScript knows context is { poolSize, activeConnections, queuedRequests }
        logger.error('Pool exhausted', {
            poolSize: error.context.poolSize,
            activeConnections: error.context.activeConnections,
            queuedRequests: error.context.queuedRequests
        });
    }

    // Or match by error code
    if (error instanceof IsambardError && error.code === ErrorCode.CONNECTION_POOL_EXHAUSTED) {
        // Handle programmatically
    }
}
```

## Import Guidance

### Preferred: Barrel Import
Import from the centralized barrel export for most use cases:

```typescript
import { ContactNotFoundError, ErrorCode, IsambardError } from '@/errors';
```

### Module-Specific Imports
For focused imports or to reduce bundle size in specific contexts:

```typescript
import { StorageError, ItemNotFoundError } from '@/errors/storage';
import { DiscordError, ChannelRegistryError } from '@/errors/discord';
import { PathSecurityError } from '@/errors/utils';
```

## Error Code Registry

All error codes are defined in `ErrorCode` enum in `codes.ts`. This enables:
- **Programmatic error handling** without `instanceof` checks
- **Switch statements** on error types
- **Telemetry and logging** with consistent identifiers
- **API error responses** with stable error codes

Example:
```typescript
switch (error.code) {
    case ErrorCode.CONTACT_NOT_FOUND:
        return { status: 404, message: 'Contact not found' };
    case ErrorCode.VALIDATION_ERROR:
        return { status: 400, message: 'Invalid input' };
    default:
        return { status: 500, message: 'Internal error' };
}
```

## Best Practices

1. **Always use custom errors** — never throw generic `Error` or string messages
2. **Provide context** — include actionable debugging data in the `context` object
3. **Don't expose internals** — avoid leaking sensitive data or implementation details
4. **Use instanceof for recovery** — check error types when recovery logic differs
5. **Use error codes for telemetry** — log `error.code` for aggregation and alerting
6. **Document error conditions** — explain when and why the error is thrown in JSDoc

## Common Patterns

### Catch and Wrap
```typescript
try {
    await externalApi.call();
} catch (err) {
    throw new MessageFetchError(
        channelId,
        err instanceof Error ? err.message : String(err)
    );
}
```

### Retry on Specific Errors
```typescript
if (error instanceof DynamoTimeoutError) {
    // Retry with backoff
    await retryWithBackoff(operation);
} else {
    // Fail fast
    throw error;
}
```

### Hierarchical Catch Blocks
```typescript
try {
    await operation();
} catch (error) {
    if (error instanceof ContactNotFoundError) {
        // Specific handling for a missing contact
        await createContact(error.context.personId);
    } else if (error instanceof StorageError) {
        // General storage error handling
        logStorageFailure(error);
    } else {
        throw error;
    }
}
```

## Error Handling Policy

Three patterns coexist in the codebase. Choose based on the decision tree below.

### Pattern 1: Throw Immediately

**When:** Critical path — authentication, configuration loading, state machine violations, data integrity.

**Why:** These errors indicate the system cannot safely continue. Letting execution proceed would corrupt state or produce incorrect results.

**Examples:** `InvariantViolationError` for unreachable-in-practice invariants, `ZodError` in config parsing.

### Pattern 2: Log and Degrade Gracefully

**When:** Optional or degradable features — email inbox in perch context, Bluesky DMs, tag index operations, event summarization.

**Why:** The primary function can continue without this data. Logging preserves visibility without taking down unrelated features.

**Convention:**
```typescript
try {
    return await buildOptionalSection();
} catch (error) {
    logger.warn({ error, msg: 'Failed to build optional section, skipping' });
    return undefined;
}
```

**Examples:** `buildEmailInboxSection` and `buildBskyDMSection` in `context-builder.ts`.

### Pattern 3: Return Structured MCP Error

**When:** User-facing MCP tool handlers where the agent needs to understand and recover from the error.

**Why:** MCP protocol requires structured responses. Throwing would crash the tool invocation rather than returning a usable error message to the agent.

**Convention:**
```typescript
return mcpErrorResult('Descriptive message the agent can act on');
```

**Examples:** Memory tool handlers in `handlers.ts`, Discord MCP server tools, inbox MCP server tools.

### Decision Tree

```
Is this a user-facing MCP tool?
  → YES: Return structured MCP error (Pattern 3)
  → NO: Can the caller safely continue without this result?
    → YES: Log and return undefined (Pattern 2)
    → NO: Throw immediately (Pattern 1)
```
