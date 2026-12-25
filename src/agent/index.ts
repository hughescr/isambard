/**
 * Agent module exports
 *
 * Provides Claude agent creation, memory MCP server, and context building.
 */

export { formatTimeHeader } from './time-header';
export { processResponse } from './no-response';
export { createCompactionHooks } from './hooks/compaction';
export { createBootBundleHooks } from './hooks/boot-bundle';
export { createSessionLifecycleHooks } from './hooks/lifecycle';
export { createTaskLaunchHooks } from './hooks/task-launch';
export { createAgentNamingHooks } from './hooks/agent-naming';
export { createPeerMessageHooks } from './hooks/peer-message';
export { mergeHookMaps } from './hooks/index';
export { createContextBuilder, type ContextBuilder, type CalendarService } from './context-builder';
export { createMemoryMCPServer } from './memory-mcp-server';
export { createDiscordMCPServer } from './discord-mcp-server';
export { buildSessionSystemPrompt, buildSubagentSystemPrompt } from './prompts/index.js';
export type { ResolvedUser, UserResolveResult, PlatformImage } from './types';
export type { MCPMessageSearchService } from './discord-ports';

export { createTaskListReader } from './task-list-reader';

// Question Registry
export { QuestionRegistry, type QuestionOption, type QuestionAnswer } from './question-registry';

// Answer Classifier
export { AnswerClassifier, classifyWithHaiku } from './answer-classifier';

// Perch
export * from './perch';

// Long-lived session core
export * from './session';

// Skill/Agent Loader
export { syncAgentsAndSkills } from './skill-agent-loader';

// Text Generator
export { generateText, generateTextWithSystemPrompt } from './text-generator';

// Email MCP Server
export { createEmailMCPServer } from './email-mcp-server';
export type { ApprovalCardPresentation, EmailApprovalCardPort } from './email-mcp-server';

// Discord Inbox MCP Server
export { createDiscordInboxMCPServer } from './discord-inbox-mcp-server';

// Bsky MCP Server
export { createBskyMCPServer } from './bsky-mcp-server';

// CalDAV MCP Server
export { createCaldavMCPServer } from './caldav-mcp-server';

// Media MCP Server
export { createMediaMCPServer } from './media-mcp-server';

// Wikipedia MCP Server
export { createWikipediaMCPServer } from './wikipedia-mcp-server';

// Health MCP Server
export { createHealthMCPServer } from './health-mcp-server';

// Contacts MCP Server
export { createContactsMCPServer } from './contacts-mcp-server';

// Person Context MCP Server
export { createPersonContextMCPServer } from './person-context-mcp-server';

// Browser MCP Server
export { createBrowserMCPServer } from './browser-mcp-server';
export type { BrowserAdapter, BrowserHostPolicy } from './browser';
export { createWebViewAdapter } from './browser';

// Zotero MCP Server (shared group library)
export { createZoteroMCPServer } from './zotero-mcp-server';

// Identity Source
export { createIdentitySource, type IdentitySource } from './identity-source';

// Live Signals
export { LiveSignals, type Signal, type RecentTool, type RecentChannel } from './live-signals';

// Stream Tracker
export { type StreamProgress } from './stream-tracker';

// Continuation Prompt Builder
export { type ContinuationContext, buildContinuationNote } from './continuation-prompt-builder';

// Activity Logger
export { createActivityLogger, type ActivityLogger } from './activity-types';

// History Providers
export type { HistoryEntry, HistoryFetchFailure, HistoryFetchParams, HistoryFetchResult, PlatformHistoryProvider } from './history-providers';
export { PersonHistoryCoordinator } from './history-providers';
