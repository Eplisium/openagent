/**
 * 🚀 OpenAgent v4.0 - Main Entry Point
 * The Ultimate AI Agent with 400+ Models
 * 
 * A production-grade agentic AI assistant on par with Claude Code, Cursor, and Codex.
 * 
 * New in v4.0 (2026 Edition):
 * - Native fetch (undici) — zero axios dependency
 * - AbortController for request/stream cancellation
 * - Request deduplication (coalesce identical in-flight requests)
 * - Content-hashed cache keys (no collisions)
 * - Real cost tracking from API usage data
 * - Provider preferences for latency optimization
 * - Improved streaming with proper SSE parsing
 * - Enhanced subagent orchestration
 */

// Core client
export { OpenRouterClient } from './OpenRouterClient.js';

// Error classes
export {
  AgentError,
  ToolExecutionError,
  ContextOverflowError,
  AgentAbortError,
  OpenRouterError,
  RateLimitError,
  AuthenticationError,
  AbortError,
  ToolErrorType,
} from './errors.js';

// Configuration
export {
  CONFIG,
  PLUGINS,
} from './config.js';

// Utilities
export * from './utils.js';

// Agent system
export { Agent } from './agent/Agent.js';
export { AgentSession } from './agent/AgentSession.js';
export { GitCheckpoint } from './agent/GitCheckpoint.js';
export { MultiAgent, AGENT_ROLES } from './agent/MultiAgent.js';
export { SubagentManager } from './agent/SubagentManager.js';
export { SUBAGENT_SPECIALIZATIONS } from './agent/subagents/specializations.js';
export { TaskManager, FeatureStatus } from './agent/TaskManager.js';

// Tools
export {
  ToolRegistry,
  createDefaultRegistry,
  fileTools,
  shellTools,
  webTools,
  gitTools,
  createSubagentTools,
} from './tools/index.js';

// Memory & Skills
export { MemoryManager } from './memory/MemoryManager.js';
export { SkillManager, Skill } from './skills/SkillManager.js';
export { HookManager, HookType } from './hooks/HookManager.js';

// Protocols (A2A, AG-UI)
export { A2AAgent, A2AClient, Task, TaskState, AgentCard } from './protocols/a2a.js';
export { AGUIServer, AGUIEvent, EventType } from './protocols/agui.js';

// Plugin System
export { PluginManager } from './plugins/PluginManager.js';
export { Plugin } from './plugins/Plugin.js';
export { validateManifest } from './plugins/PluginManifest.js';

// Tools (additional)
export { createCheckpointTools } from './tools/checkpointTools.js';
export { createPluginTools } from './tools/pluginTools.js';

// CLI
export { CLI } from './cli.js';

// Main function
import { CLI } from './cli.js';
// CONFIG import removed — not used in this file


/**
 * Create a quick agent instance for programmatic use
 * Model must be specified in options
 */
export async function createAgent(options = {}) {
  if (!options.model) {
    throw new Error('Model must be specified when creating an agent. Use ModelBrowser to select a model first.');
  }
  
  const { Agent } = await import('./agent/Agent.js');
  const { ToolRegistry } = await import('./tools/ToolRegistry.js');
  const { createFileTools } = await import('./tools/fileTools.js');
  const { createShellTools } = await import('./tools/shellTools.js');
  const { webTools } = await import('./tools/webTools.js');
  const { createGitTools } = await import('./tools/gitTools.js');
  const { PermissionEngine } = await import('./permissions/PermissionEngine.js');

  const workingDir = options.workingDir || process.cwd();
  const workspaceDir = options.workspaceDir || null;
  const permissions = {
    allowFileDelete: true,
    ...options.permissions,
  };
  const allowFullAccess = options.allowFullAccess === true || permissions.allowFullAccess === true;
  
  const registry = new ToolRegistry({ permissions });
  registry.registerAll([
    ...createFileTools({ baseDir: workingDir, workspaceDir, permissions, allowFullAccess }),
    ...createShellTools({ baseDir: workingDir, workspaceDir, permissions, allowFullAccess }),
    ...webTools,
    ...createGitTools({ baseDir: workingDir, workspaceDir }),
  ]);

  // Attach the permission engine so modes, allow/deny rules and guard-rules
  // hard denies (e.g. `rm -rf /`, writes to system paths) apply to programmatic
  // callers too — not only to AgentSession.
  const permissionEngine = new PermissionEngine({
    workingDir,
    mode: options.permissionMode || (allowFullAccess ? 'auto' : 'accept-edits'),
    allowedTools: options.allowedTools,
    disallowedTools: options.disallowedTools,
    projectTrusted: options.projectTrusted,
    onApprovalRequest: options.onApprovalRequest,
  });
  registry.setPermissionEngine(permissionEngine);
  
  return new Agent({
    tools: registry,
    ...options,
  });
}

/**
 * Run a quick task without setting up full session
 */
export async function quickRun(task, options = {}) {
  const agent = await createAgent(options);
  return agent.run(task);
}

/**
 * Chat without tools
 */
export async function quickChat(message, options = {}) {
  const { OpenRouterClient } = await import('./OpenRouterClient.js');
  const client = new OpenRouterClient(options);
  return client.chat([{ role: 'user', content: message }], options);
}

async function main() {
  const cli = new CLI({
    workingDir: process.cwd(),
    autoSave: true,
  });
  
  await cli.start();
}

// Run if called directly (robust Windows/Linux detection)
import { fileURLToPath } from 'url';
import path from 'path';

const __filename = fileURLToPath(import.meta.url);
const argvPath = process.argv[1] ? path.resolve(process.argv[1]) : '';

if (argvPath && __filename === argvPath) {
  main().catch(error => {
    console.error('Fatal error:', error.message);
    process.exit(1);
  });
}
