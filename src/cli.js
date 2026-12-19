#!/usr/bin/env node
/**
 * 💻 OpenAgent CLI v0.1.20
 * Interactive terminal with real-time streaming & tool visualization
 *
 * Architecture:
 *   cli.js (orchestrator) → delegates to:
 *     cli/constants.js   — templates, commands, health checks
 *     cli/formatting.js  — number/text/duration formatting
 *     cli/display.js     — all visual output & panels
 *     cli/sessionOps.js  — save/load/export/undo/diff
 *     cli/stateOps.js    — persistent local state
 *     cli/errorUtils.js  — error categorization & suggestions
 */

// ── Optional V8 compile cache (Node >= 22.1) ──
// ESM static imports are hoisted, so this call cannot affect the lightweight static imports
// below — it applies to the heavy modules loaded later via dynamic import() in resolveImports().
// Opt-in only: on Windows (Node 24) benchmarks the cache made startup ~120-150ms SLOWER
// (cache read/verify overhead outweighed compile savings), so it's off by default.
// Enable with OPENAGENT_COMPILE_CACHE=1 (or Node's own NODE_COMPILE_CACHE=<dir>).
import nodeModule from 'node:module';
if (process.env.OPENAGENT_COMPILE_CACHE === '1' || process.env.OPENAGENT_COMPILE_CACHE === 'true') {
  try {
    nodeModule.enableCompileCache?.();
  } catch {
    // Compile cache is a best-effort optimization; ignore unsupported runtimes.
  }
}

// ── Lightweight imports (always loaded — small, fast) ──
import chalk from './utils/chalk-compat.js';
import fs from './utils/fs-compat.js';
import path from 'path';
import { fileURLToPath } from 'url';
import { CONFIG } from './config.js';
import { getInstallationDir, isInsideInstallationDir } from './paths.js';
import {
  findProjectConfig, formatUntrustedNotice, getTrustStorePath, isFolderTrusted, trustFolder, trustFolderForSession,
} from './permissions/trust.js';
import { resolveCommand, parseCommand } from './cli/commands.js';
import { multilinePrompt, MultilineInput } from './cli/multilineInput.js';
import { createActivityIndicator, restoreCursor } from './cli/animation.js';
import { getTheme, nextTheme, getActiveSkin, getSkinTheme } from './cli/themes.js';
import { logger } from './logger.js';

// ── Heavy imports deferred until start() — resolves in parallel for ~400ms startup savings ──
// These are module-level so all existing code sees them as plain variables after resolveImports().
let spinner, parseXmlToolCalls, hasXmlToolCalls;
let AgentSession, ModelBrowser, processInput, readDroppedFile, formatDroppedContent;
let isVisionModel, buildMultimodalMessage;
let runOnboarding, createReadlineInterfaceWithTerminalReset, promptWithTerminalReset;

/**
 * Resolve all heavy imports in parallel. Called once in start() — all subsequent
 * access is synchronous via the module-level variables above.
 */
let importsPromise = null;

export async function resolveImports() {
  if (AgentSession && ModelBrowser && spinner) return;

  importsPromise ||= Promise.all([
    import('./utils/spinners.js'),
    import('./tools/xmlToolParser.js'),
    import('./agent/AgentSession.js'),
    import('./ModelBrowser.js'),
    import('./inputHandler.js'),
    import('./vision.js'),
    import('./cli/onboarding.js'),
    import('./cli/terminal.js'),
  ]);

  const results = await importsPromise;
  spinner = results[0].spinner;
  parseXmlToolCalls = results[1].parseXmlToolCalls;
  hasXmlToolCalls = results[1].hasXmlToolCalls;
  AgentSession = results[2].AgentSession;
  ModelBrowser = results[3].ModelBrowser;
  processInput = results[4].processInput;
  readDroppedFile = results[4].readDroppedFile;
  formatDroppedContent = results[4].formatDroppedContent;
  isVisionModel = results[5].isVisionModel;
  buildMultimodalMessage = results[5].buildMultimodalMessage;
  runOnboarding = results[6].runOnboarding;
  createReadlineInterfaceWithTerminalReset = results[7].createReadlineInterfaceWithTerminalReset;
  promptWithTerminalReset = results[7].promptWithTerminalReset;
}


// ── Extracted modules ──────────────────────────────────────────
import {
  WORKFLOW_TEMPLATES,
  HEALTH_CHECKS,
  COMMAND_ENTRIES,
} from './cli/constants.js';

import {
  formatCompactNumber,
  formatDuration,
  shortenModelLabel,
  deduplicateResponse,
} from './cli/formatting.js';

import {
  formatCommandList,
  getShortcutSummary,
  getInputShortcutSummary,
  printAIResponse,
  printUserMessage,
  createStreamingRenderer,
  printIntermediateContent,
  contentWasAlreadyRendered,
  stripAlreadyRenderedPrefix,
  printIterationLabel,
  printEnhancedToolCallStart,
  printEnhancedToolCallEnd,
  printEnhancedTaskSummary,
  buildPromptStatusLine as buildDisplayPromptStatusLine,
  printGoodbye,
  showTools,
  showStats,
  showAgents,
  showHistory,
  showHelp,
  showCost,
  showContext,
  printBanner as printDisplayBanner,
} from './cli/display.js';

import {
  saveSession,
  loadSession,
  resumeSavedSession,
  resumeSessionCommand,
  adoptLoadedSession,
  handleSessionCommand,
  handleUndo,
  handleDiff,
  handleExport,
  resetSession,
  runShellCommand,
} from './cli/sessionOps.js';

import { loadState, saveState } from './cli/stateOps.js';
import { handleSkillsCommand, handleShellSkillsCommand } from './cli/skills-handler.js';
import {
  createApprovalHandler,
  nextPermissionMode,
  describePermissionMode,
  PERMISSION_MODE_CYCLE,
} from './cli/approvalPrompt.js';
import { parseCliArgs, resolvePermissionMode, EXIT_BAD_ARGS } from './cli/headless.js';
import { ProcessManager } from './tools/ProcessManager.js';

import {
  showSmartError,
  generateErrorSuggestions,
} from './cli/errorUtils.js';

function streamFinishHandled(result) {
  return result === true || result === 'rendered' || result === 'already-rendered';
}

function printPendingFinalResponse(cli, finalResponse, streamRenderedSomething = false) {
  if (!finalResponse?.trim()) return false;

  if (streamRenderedSomething) {
    const unrenderedContent = stripAlreadyRenderedPrefix(cli, finalResponse);
    if (!unrenderedContent.trim()) return true;
    if (unrenderedContent === finalResponse && contentWasAlreadyRendered(cli, finalResponse)) return true;
  }

  return printAIResponse(cli, finalResponse);
}

// ═══════════════════════════════════════════════════════════════════
// 💻 CLI Class
// ═══════════════════════════════════════════════════════════════════

export class CLI {
  constructor(options = {}) {
    this.workingDir = options.workingDir || process.cwd();
    this.session = null;
    this.modelBrowser = null;
    this.streaming = true;
    this.verbose = true;
    this.allowFullAccess = options.allowFullAccess === true || options.permissions?.allowFullAccess === true;
    this.perfLogging = options.perfLogging === true;
    this.permissions = {
      allowFileDelete: true,
      ...options.permissions,
      allowFullAccess: this.allowFullAccess,
    };
    this.history = [];
    this.mode = 'agent';

    // Permission / approval settings (forwarded to AgentSession)
    this.permissionMode = options.permissionMode || (this.allowFullAccess ? 'auto' : null);
    this.allowedTools = Array.isArray(options.allowedTools) ? options.allowedTools : [];
    this.disallowedTools = Array.isArray(options.disallowedTools) ? options.disallowedTools : [];
    this._approvalHandler = null;

    // --trust-project, and a listener for the active session (the companion server mirrors it)
    this.trustProject = options.trustProject === true;
    this.onSessionChange = typeof options.onSessionChange === 'function' ? options.onSessionChange : null;

    // Startup options: --resume [id] / --continue / --model
    this.resumeTarget = options.resume ?? null;
    this.continueSession = options.continueSession === true;
    this.initialModel = options.model || null;

    this.maxHistorySize = 100;

    // Session tracking
    this.sessionStartTime = Date.now();
    this.totalCost = 0;
    this.totalTokens = 0;
    this.taskCount = 0;

    // Auto-save settings
    this.autoSave = options.autoSave !== false;
    this.autoSaveInterval = options.autoSaveInterval || 5 * 60 * 1000;
    this.lastSaveTime = Date.now();
    this.autoSaveTimer = null;
    this.sessionSaveInFlight = null;

    // Enhanced state management
    this.state = null;
    this.currentTask = null;
    this.taskStartTime = null;
    this._abortRequested = false;
    this._abortSummaryPrinted = false;
    this._taskInputBuffer = '';
    this.promptCount = 0;
    this.promptActive = false;

    // Theme system
    this.currentTheme = 'openagent';
    this.theme = getSkinTheme();

    // File content cache for inline diffs
    this.fileContentCache = new Map();
  }

  // ── Lifecycle ────────────────────────────────────────────────

  async start() {
    await resolveImports(); // Resolve heavy imports in parallel (~400ms, cached after first call)
    console.clear();
    await this.loadState();
    this.printBanner();
    const skin = getActiveSkin();
    console.log(chalk.hex(this.theme.text)(`  ${skin.branding.welcome}`));

    if (!CONFIG.API_KEY) {
      this.showSmartError('api_key_missing', {
        message: 'No API Key Found',
        suggestions: [
          'Set OPENROUTER_API_KEY in your .env file',
          'Get your key at https://openrouter.ai/keys',
          'Run /doctor to check your environment setup'
        ]
      });
      process.exit(1);
    }

    console.log(chalk.hex(this.theme.success)('  ✓ api key configured'));
    console.log(chalk.hex(this.theme.muted)(`  ${this.workingDir}`));
    await this.checkFolderTrust();

    // Initialize model browser
    this.modelBrowser = new ModelBrowser();
    const modelSpinner = spinner(chalk.gray('Loading models from OpenRouter...'), { color: 'cyan' });
    try {
      await this.modelBrowser.init();
      const sourceSuffix = this.modelBrowser.lastLoadSource === 'cache' || this.modelBrowser.lastLoadSource === 'stale-cache'
        ? ' from cache' : '';
      modelSpinner.success(chalk.hex(this.theme.success)(`Loaded ${this.modelBrowser.models.length} models${sourceSuffix}`));
    } catch (e) {
      modelSpinner.error(chalk.red(`Failed to load models: ${e.message}`));
      console.log(chalk.hex(this.theme.warning)('  Cannot continue without models. Check your API key and internet connection.'));
      process.exit(1);
    }

    // First-run onboarding
    if (this.state.firstRun) {
      await runOnboarding(this.state, () => this.saveState(), this.modelBrowser);
    }
    let resumedSession = null;
    if (this.resumeTarget || this.continueSession) {
      resumedSession = await this._resumeAtStartup();
    }

    let selectedModel;
    if (resumedSession) {
      selectedModel = this.initialModel || resumedSession.agent.model;
      if (this.initialModel) this.syncSessionModelState(this.initialModel);
    } else {
      selectedModel = this.initialModel || await this.selectModel();
      if (this.initialModel) await this.modelBrowser.addRecent?.(this.initialModel);
      const initSpinner = spinner(chalk.gray('Initializing session...'), { color: 'cyan' });
      try {
        this.createSession({ modelId: selectedModel });
        initSpinner.success(chalk.hex(this.theme.success)('Session initialized'));
      } catch (error) {
        initSpinner.error(chalk.red(`Failed to initialize session: ${error.message}`));
        process.exit(1);
      }
    }

    // Session info — Hermes-style summary
    const modelInfo = this.modelBrowser.getModel(selectedModel);
    const contextLength = modelInfo?.contextLength || CONFIG.MAX_CONTEXT_TOKENS;
    const toolCount = this.session.toolRegistry?.list()?.length || 0;
    const modelShort = shortenModelLabel(this.session.agent.model);

    console.log('');
    console.log(chalk.hex(this.theme.accent)(`  ${modelShort}`) + chalk.hex(this.theme.muted)(` · ${formatCompactNumber(contextLength)} context · ${toolCount} tools`));
    console.log(chalk.hex(this.theme.muted)(`  ${this.workingDir}`));

    // Installation directory warning
    if (isInsideInstallationDir(this.workingDir) && !this.allowFullAccess) {
      const installDir = getInstallationDir();
      console.log(chalk.hex(this.theme.warning)('  ⚠ installation protection active'));
      console.log(chalk.hex(this.theme.muted)(`  Installation: ${installDir}`));
      console.log(chalk.hex(this.theme.muted)('  Run OpenAgent from a project directory to allow writes.'));
    }

    if (this.permissionMode) {
      console.log(chalk.hex(this.theme.muted)(`  mode: ${this.permissionMode} · ${describePermissionMode(this.permissionMode)} · /mode to change`));
    }

    if (this.autoSave) this.startAutoSave();

    console.log('');
    console.log(chalk.hex(this.theme.muted)(`  ${'─'.repeat(Math.min(process.stdout.columns || 80, 72))}`));
    console.log(formatCommandList(undefined, this.theme).split('\n').map(line => `  ${line}`).join('\n'));
    console.log(chalk.hex(this.theme.muted)(`  ${getShortcutSummary()} · ${getInputShortcutSummary()}`));
    console.log('');

    await this.mainLoop();
  }

  /**
   * Project config that can run code or widen permissions (settings allow rules,
   * defaultMode, hooks, providers.json, plugins) is ignored until the folder is
   * trusted. Asks only when such config exists. Must run before sessions are created.
   * @returns {Promise<boolean>} true when project config applies
   */
  async checkFolderTrust() {
    if (this.trustProject) {
      trustFolderForSession(this.workingDir);
      return true;
    }
    if (isFolderTrusted(this.workingDir)) return true;
    const found = findProjectConfig(this.workingDir);
    if (found.length === 0) return false;

    const muted = chalk.hex(this.theme.muted);
    const success = chalk.hex(this.theme.success);
    console.log('');
    console.log(chalk.hex(this.theme.warning)('  ⚠ This folder has OpenAgent config that can run code or change permissions:'));
    for (const item of found) {
      console.log(muted(`    • ${item.detail} (${path.relative(this.workingDir, item.file) || item.file})`));
    }
    if (!process.stdin.isTTY) {
      console.log(muted('  Ignoring it. Start with --trust-project to apply it.'));
      return false;
    }

    const { choice } = await promptWithTerminalReset([{
      type: 'list',
      name: 'choice',
      message: 'Trust this folder?',
      choices: [
        { name: 'No, ignore this config', value: 'no' },
        { name: 'Yes, for this session', value: 'session' },
        { name: 'Yes, and remember this folder', value: 'remember' },
      ],
      default: 'no',
    }]);

    if (choice === 'remember') {
      try {
        trustFolder(this.workingDir);
        console.log(success(`  ✓ trusted (saved in ${getTrustStorePath()})`));
      } catch (error) {
        trustFolderForSession(this.workingDir);
        console.log(chalk.hex(this.theme.warning)(`  ⚠ Could not save trust (${error.message}); trusted for this session only.`));
      }
      return true;
    }
    if (choice === 'session') {
      trustFolderForSession(this.workingDir);
      console.log(success('  ✓ trusted for this session'));
      return true;
    }
    console.log(muted('  Ignoring this folder\'s config. Start with --trust-project to apply it.'));
    return false;
  }

  /**
   * Handle `--resume [id]` / `--continue` at startup. With `--resume` and no id,
   * shows the session picker. Returns the loaded session or null.
   */
  async _resumeAtStartup() {
    try {
      if (this.resumeTarget === true) {
        await loadSession(this);
        return this.session || null;
      }
      const loaded = await resumeSavedSession({
        workingDir: this.workingDir,
        sessionId: typeof this.resumeTarget === 'string' ? this.resumeTarget : null,
        sessionOptions: this.getSessionPermissionOptions(),
      });
      if (!loaded) {
        const what = typeof this.resumeTarget === 'string' ? `session ${this.resumeTarget}` : 'a previous session';
        console.log(chalk.hex(this.theme.warning)(`  ⚠ Could not find ${what}; starting a new one.`));
        return null;
      }
      adoptLoadedSession(this, loaded);
      console.log(chalk.hex(this.theme.success)(`  ✓ resumed ${loaded.sessionId}`));
      if (loaded.metadata?.lastTask) {
        console.log(chalk.hex(this.theme.muted)(`  last task: ${loaded.metadata.lastTask}`));
      }
      return loaded;
    } catch (error) {
      console.log(chalk.red(`  ✗ Resume failed: ${error.message}`));
      return null;
    }
  }

  // ── Main Loop ────────────────────────────────────────────────

  async mainLoop() {
    while (true) {
      try {
        restoreCursor();
        const statusLine = this.buildPromptStatusLine();
        const promptSymbol = getActiveSkin().branding?.promptSymbol || '❯';
        const promptStr = chalk.hex(this.theme.accent).bold(`${promptSymbol} `);

        let input;
        this.promptActive = true;
        try {
          input = await multilinePrompt({
            prompt: promptStr,
            statusLine: statusLine,
            theme: this.theme,
            placeholder: 'Ask anything, or type / for commands',
            commands: COMMAND_ENTRIES.map(entry => entry[0].split(' ')[0]),
            echo: false,
          });
        } finally {
          this.promptActive = false;
        }
        this.promptCount++;

        if (input === MultilineInput.CANCEL) break;

        if (input === MultilineInput.CLEAR_SCREEN) { console.clear(); continue; }
        if (input === MultilineInput.CYCLE_THEME) {
          this.currentTheme = nextTheme(this.currentTheme);
          this.theme = getTheme(this.currentTheme);
          console.log(chalk.hex(this.theme.accent)(`  theme: ${this.theme.name}`));
          continue;
        }
        if (input === MultilineInput.SHOW_STATS) {
          showStats(this);
          continue;
        }

        const trimmed = input.trim();
        if (!trimmed) continue;

        // Process input for drag-and-drop detection
        const processed = await processInput(trimmed, { validateExistence: true });

        if (processed.type === 'paths' && processed.paths.length > 0) {
          const dropResults = [];
          const imageResults = [];
          for (const dropPath of processed.paths) {
            try {
              const result = await readDroppedFile(dropPath);
              if (result.type === 'image') { imageResults.push(result); } else { dropResults.push(result); }
              console.log(chalk.dim(`  Detected: ${result.name || path.basename(dropPath)} (${result.type})`));
            } catch (err) { console.log(chalk.yellow(`  Could not read: ${dropPath} - ${err.message}`)); }
          }
          let contextText = formatDroppedContent(dropResults);
          if (imageResults.length > 0) {
            const modelId = this.session?.agent?.model || '';
            if (isVisionModel(modelId)) {
              const images = imageResults.map(img => ({ base64: img.base64, mimeType: img.mimeType }));
              const textPart = contextText + '\\n\\nAnalyze attached images: ' + imageResults.map(i => i.name).join(', ');
              const multimodalMsg = buildMultimodalMessage(textPart, images);
              console.log(chalk.green(`  ${imageResults.length} image(s) attached for vision`));
              this.taskCount++; await this.runAgentTaskWithContext(multimodalMsg); continue;
            } else {
              contextText += '\\n\\nImages dropped: ' + imageResults.map(i => `${i.name} (${i.mimeType})`).join(', ');
            }
          }
          if (contextText) { this.taskCount++; await this.runAgentTask('Analyze dropped content:\\n\\n' + contextText); }
          continue;
        }

        if (processed.type === 'mixed' && processed.paths.length > 0) {
          const dropResults = [];
          const imageResults = [];
          for (const dropPath of processed.paths) {
            try {
              const result = await readDroppedFile(dropPath);
              if (result.type === 'image') { imageResults.push(result); } else { dropResults.push(result); }
            } catch { /* skip unreadable dropped files */ }
          }
          const contextText = formatDroppedContent(dropResults);
          if (imageResults.length > 0) {
            const modelId = this.session?.agent?.model || '';
            if (isVisionModel(modelId)) {
              const images = imageResults.map(img => ({ base64: img.base64, mimeType: img.mimeType }));
              const fullText = (contextText ? contextText + '\\n\\n' : '') + processed.text;
              const multimodalMsg = buildMultimodalMessage(fullText, images);
              console.log(chalk.green(`  ${imageResults.length} image(s) attached`));
              this.taskCount++; await this.runAgentTaskWithContext(multimodalMsg); continue;
            }
          }
          const fullTask = contextText ? `Context from dropped files:\\n\\n${contextText}\\n\\n---\\n\\nUser request: ${processed.text}` : processed.text;
          this.taskCount++; await this.runAgentTask(fullTask); continue;
        }

        const command = trimmed.startsWith('/') ? resolveCommand(trimmed) : trimmed;

        if (command.startsWith('/') || command.startsWith('!')) printUserMessage(this, trimmed);

        if (command.startsWith('/')) {
          const shouldContinue = await this.handleCommand(command);
          if (!shouldContinue) break;
          continue;
        }

        if (command.startsWith('!')) {
          await runShellCommand(this, command.slice(1));
          continue;
        }

        this.taskCount++;
        await this.runAgentTask(trimmed);
      } catch (error) {
        logger.error('Unexpected error', { message: error.message, stack: process.env.DEBUG ? error.stack : undefined });
        console.log(chalk.yellow('  The CLI encountered an error but will continue running.'));
      }
    }

    await printGoodbye(this);
  }

  // ── Paste Mode ───────────────────────────────────────────────

  async handlePaste() {
    console.log(chalk.yellow('\n  paste mode'));
    console.log(chalk.gray('Paste your content below. Type "END" on a new line to finish.\n'));

    const lines = [];
    const readline = await import('readline');
    const rl = await createReadlineInterfaceWithTerminalReset(readline, {
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });

    await new Promise((resolve) => {
      rl.on('line', (line) => {
        if (line.trim() === 'END') { rl.close(); resolve(); }
        else { lines.push(line); }
      });
    });

    const pastedText = lines.join('\n');
    if (!pastedText.trim()) { console.log(chalk.gray('No content provided.')); return; }

    const charCount = pastedText.length;
    const lineCount = lines.length;

    console.log(chalk.yellow(`\n  content captured (${lineCount} lines, ${charCount.toLocaleString()} chars):`));
    console.log(chalk.dim('─'.repeat(60)));
    for (const line of lines.slice(0, 10)) { console.log(chalk.gray(line)); }
    if (lines.length > 10) { console.log(chalk.dim(`... (${lines.length - 10} more lines)`)); }
    console.log(chalk.dim('─'.repeat(60)));

    const { action } = await promptWithTerminalReset([{
      type: 'list',
      name: 'action',
      message: 'What would you like to do?',
      choices: [
        { name: '✓ Send this content', value: 'send' },
        { name: '✗ Cancel', value: 'cancel' }
      ]
    }]);

    if (action === 'cancel') { console.log(chalk.gray('Cancelled.')); return; }

    console.log(chalk.green('✓ Sending content...'));
    this.taskCount++;
    await this.runAgentTask(pastedText);
  }

  // ── Auto-Save ────────────────────────────────────────────────

  startAutoSave() {
    this.stopAutoSave();
    this.autoSaveTimer = setInterval(async () => {
      if (!this.session || this.sessionSaveInFlight) return;
      if (Date.now() - this.lastSaveTime < this.autoSaveInterval) return;
      try {
        this._syncSessionCostMeta();
        this.sessionSaveInFlight = this.session.save();
        await this.sessionSaveInFlight;
        this.lastSaveTime = Date.now();
        if (this.verbose && !this.promptActive) {
          console.log(chalk.dim('\n  auto-saved session'));
        }
      } catch { /* auto-save failure is non-fatal */ } finally {
        this.sessionSaveInFlight = null;
      }
    }, this.autoSaveInterval);
    this.autoSaveTimer.unref?.();
  }

  stopAutoSave() {
    if (this.autoSaveTimer) {
      clearInterval(this.autoSaveTimer);
      this.autoSaveTimer = null;
    }
  }

  /** Sync CLI-level cost/session state into the AgentSession for persistence */
  _syncSessionCostMeta() {
    if (this.session?.setCLISessionMeta) {
      this.session.setCLISessionMeta({
        sessionStartTime: this.sessionStartTime,
        totalCost: this.totalCost,
        totalTokens: this.totalTokens,
        taskCount: this.taskCount,
      });
    }
  }

  // ── Banner & Status ──────────────────────────────────────────

  printBanner() {
    printDisplayBanner();
  }

  buildPromptStatusLine() {
    if (!this.session?.agent) return chalk.hex(this.theme.muted)('─ ready');
    return buildDisplayPromptStatusLine(this);
  }

  // ── Session Management ───────────────────────────────────────

  getContextUsage() {
    if (!this.session?.agent) return 0;
    return this.session.agent.getContextStats().percent;
  }

  syncSessionModelState(modelId = this.session?.agent?.model) {
    if (!this.session?.agent || !modelId) return null;
    this.session.model = modelId;
    this.session.agent.model = modelId;
    const model = this.modelBrowser?.getModel(modelId) || null;
    const contextLength = this.modelBrowser?.getContextLength(modelId) || CONFIG.MAX_CONTEXT_TOKENS;
    const maxOutput = model?.maxOutput || CONFIG.DEFAULT_PARAMS.max_tokens;
    this.session.agent.setMaxContextTokens(contextLength);
    this.session.agent.setMaxOutputTokens(maxOutput);
    return { model, contextLength };
  }

  createSession({
    modelId = this.session?.agent?.model || this.session?.model,
    sessionId,
    activeWorkspace = null,
    openAgentDir = this.session?.workspaceManager?.openAgentDir,
    saveDir = this.session?.saveDir,
    taskDir = this.session?.taskManager?.taskDir,
  } = {}) {
    if (!modelId) throw new Error('Model must be selected before creating a session.');

    const nextSession = new AgentSession({
      workingDir: this.workingDir,
      model: modelId,
      verbose: this.verbose,
      streaming: this.streaming,
      perfLogging: this.perfLogging,
      ...this.getSessionPermissionOptions(),
      sessionId,
      activeWorkspace,
      openAgentDir,
      saveDir,
      taskDir,
    });

    this.session = nextSession;
    this.syncSessionModelState(modelId);
    this.lastSaveTime = Date.now();
    this.onSessionChange?.(nextSession);
    return nextSession;
  }

  /**
   * Permission-related AgentSession options shared by new + resumed sessions.
   */
  getSessionPermissionOptions() {
    if (!this._approvalHandler) this._approvalHandler = createApprovalHandler(this);
    return {
      permissions: this.permissions,
      allowFullAccess: this.allowFullAccess,
      ...(this.permissionMode && { permissionMode: this.permissionMode }),
      allowedTools: this.allowedTools,
      disallowedTools: this.disallowedTools,
      onApprovalRequest: this._approvalHandler,
    };
  }

  /**
   * Change permission mode for the live session (`/mode`).
   * @param {string} [mode] - explicit mode, or omit to cycle
   */
  setPermissionMode(mode) {
    const current = this.session?.getPermissionMode?.() || this.permissionMode || 'ask';
    const next = mode || nextPermissionMode(current);
    if (!PERMISSION_MODE_CYCLE.includes(next)) {
      console.log(chalk.yellow(`⚠ Unknown mode: ${next}. Options: ${PERMISSION_MODE_CYCLE.join(', ')}`));
      return false;
    }
    if (typeof this.session?.setPermissionMode !== 'function') {
      console.log(chalk.yellow('⚠ This build of AgentSession does not support permission modes yet.'));
      return false;
    }
    try {
      this.session.setPermissionMode(next);
    } catch (error) {
      console.log(chalk.red(`✗ Could not set mode: ${error.message}`));
      return false;
    }
    this.permissionMode = next;
    console.log(chalk.hex(this.theme.accent)(`  mode: ${next}`) + chalk.hex(this.theme.muted)(` · ${describePermissionMode(next)}`));
    return true;
  }

  async _beginTurnCheckpoint(userInput) {
    try {
      const mod = await import('./agent/TurnCheckpointer.js').catch(() => null);
      await mod?.beginTurn?.(userInput);
    } catch {
      // Turn checkpointing is best-effort.
    }
  }

  async _handleExtendedCommand(name, argsString) {
    let mod;
    try {
      mod = await import('./cli/extendedCommands.js');
    } catch {
      return false; // Optional module not present
    }
    if (typeof mod?.handleExtendedCommand !== 'function') return false;
    const outcome = await mod.handleExtendedCommand(name, argsString, {
      session: this.session,
      cli: this,
      print: (...args) => console.log(...args),
    });
    if (!outcome) return false;
    // Custom markdown commands expand to a prompt for the agent.
    if (typeof outcome === 'object' && typeof outcome.prompt === 'string' && outcome.prompt.trim()) {
      this.taskCount++;
      await this.runAgentTask(outcome.prompt);
    }
    return true;
  }

  async _listExtendedCommands() {
    try {
      const mod = await import('./cli/extendedCommands.js');
      const list = typeof mod?.listExtendedCommands === 'function'
        ? await mod.listExtendedCommands({ cwd: this.workingDir })
        : [];
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  isMarkdownEnabled() {
    return this.state?.preferences?.renderMarkdown !== false;
  }

  getProjectMemoryLabel() {
    const memoryPath = this.session?.memoryManager?.paths?.projectMemory;
    if (!memoryPath) return 'openagent:memory/MEMORY.md';
    const relativePath = path.relative(this.workingDir, memoryPath);
    if (!relativePath || relativePath.startsWith('..')) return memoryPath;
    return relativePath;
  }

  // ── Agent Tasks ──────────────────────────────────────────────

  async runAgentTask(task) {
    const startTime = Date.now();
    this.taskStartTime = startTime;
    this.currentTask = task;
    this._toolLineStates = [];
    this._taskCostStart = this.session?.agent?.client?.getStats?.()?.totalCost || 0;
    this._assistantHeaderPrintedForTask = null;
    this._abortRequested = false;
    this._abortSummaryPrinted = false;
    this._taskInputBuffer = '';
    this._lastIntermediateContent = null;
    this._lastIntermediateContentKey = null;
    this._lastRenderedContent = null;
    this._lastRenderedContentKey = null;
    this._renderedContentHistory = [];
    let toolCallCount = 0;
    const previousCallbacks = {
      onToolStart: this.session.agent.onToolStart,
      onToolEnd: this.session.agent.onToolEnd,
      onResponse: this.session.agent.onResponse,
      onContentDelta: this.session.agent.onContentDelta,
      onIntermediateContent: this.session.agent.onIntermediateContent,
      onIterationStart: this.session.agent.onIterationStart,
      onIterationEnd: this.session.agent.onIterationEnd,
      onStatus: this.session.agent.onStatus,
      onStreamProgress: this.session.agent.onStreamProgress,
    };

    printUserMessage(this, task);
    console.log(chalk.hex(this.theme.muted)('  Ctrl+C to cancel'));
    this._activity = createActivityIndicator(this);
    this._activity.resume('Thinking');

    this.session.agent.onIterationStart = (iteration) => {
      printIterationLabel(this, this.session.agent.formatIterationLabel?.() || iteration);
    };

    // Callbacks set before the task (e.g. the companion server's) keep receiving events
    this.session.agent.onToolStart = (toolName, args) => {
      toolCallCount++;
      printEnhancedToolCallStart(this, toolName, args, toolCallCount, startTime);
      previousCallbacks.onToolStart?.(toolName, args);
    };

    this.session.agent.onToolEnd = (toolName, result) => {
      printEnhancedToolCallEnd(this, toolName, result, startTime, toolCallCount);
      previousCallbacks.onToolEnd?.(toolName, result);
    };

    this.session.agent.onResponse = previousCallbacks.onResponse || null;
    this.session.agent.onStreamProgress = this._createStreamProgressHandler();

    this._streamRenderer = createStreamingRenderer(this);
    this.session.agent.onContentDelta = (delta) => {
      this._streamRenderer?.write(delta);
    };

    this.session.agent.onIntermediateContent = (content) => {
      if (this._streamRenderer?.active) {
        this._streamRenderer.commitIntermediate(content);
        return;
      }
      printIntermediateContent(this, content);
    };

    this.session.agent.onStatus = ({ type, message }) => {
      const formatter = type === 'compaction'
        ? chalk.hex(this.theme.accent)
        : type === 'retry'
          ? chalk.hex(this.theme.warning)
          : chalk.hex(this.theme.muted);
      this._streamRenderer?.clearLive?.();
      const print = () => console.log(formatter(`  ${message}`));
      if (this._activity) this._activity.around(print); else print();
    };

    const abortHandlerState = this._setupTaskAbortHandler();

    try {
      await this._beginTurnCheckpoint(task);
      const result = await this.session.run(task);
      this._activity?.dispose();
      this._activity = null;
      const duration = Date.now() - startTime;
      const finalResponse = deduplicateResponse(result.response || '');

      let renderedResponse = false;
      let streamRenderedSomething = false;
      if (this._streamRenderer) {
        streamRenderedSomething = this._streamRenderer._rendered === true;
        renderedResponse = streamFinishHandled(this._streamRenderer.finish(finalResponse));
      }
      if (!renderedResponse && finalResponse?.trim()) {
        renderedResponse = printPendingFinalResponse(this, finalResponse, streamRenderedSomething);
      }
      if (!renderedResponse) {
        // Safety net: agent completed but produced no visible response.
        // This can happen when the model returns empty content as its final answer.
        console.log(chalk.hex(this.theme.warning)('\n  Agent completed but produced no text response. The model may have returned empty content.'));
        console.log(chalk.hex(this.theme.muted)('  Try rephrasing your request or using a different model.'));
      }

      await printEnhancedTaskSummary(this, result, duration);

      // Reconcile cli.totalCost from client's actual cost tracking
      const clientStats = this.session?.agent?.client?.getStats?.();
      this.totalCost = clientStats?.totalCost ?? this.totalCost;

      if (this.state?.stats) {
        this.state.stats.totalTasks++;
        this.state.stats.totalTokens += result.stats?.totalTokensUsed || 0;
        this.state.stats.totalCost = this.totalCost;
      }
      this.history.push({
        type: 'agent', task,
        iterations: result.iterations,
        toolsUsed: result.stats.toolExecutions,
        timestamp: new Date().toISOString(),
        duration,
      });
      await this.saveState();

    } catch (error) {
      this._activity?.dispose();
      this._activity = null;
      if (error.name === 'AgentAbortError' || error.name === 'AbortError' || this._abortRequested) {
        this._printAbortSummary();
      } else {
        showSmartError('task_execution', {
          message: error.message,
          task,
          suggestions: generateErrorSuggestions(error, task),
          errorData: error.details || error.stack || null,
        });
      }
    } finally {
      this._teardownTaskAbortHandler(abortHandlerState);
      this._activity?.dispose();
      this._activity = null;
      Object.assign(this.session.agent, previousCallbacks);
      this._streamRenderer?.dispose?.();
      this._streamRenderer = null;
      this.currentTask = null;
      this.taskStartTime = null;
    }
  }

  async runAgentTaskWithContext(multimodalMsg) {
    const startTime = Date.now();
    this.taskStartTime = startTime;
    this.currentTask = multimodalMsg.content?.find(c => c.type === 'text')?.text || '[multimodal]';
    this._toolLineStates = [];
    this._taskCostStart = this.session?.agent?.client?.getStats?.()?.totalCost || 0;
    this._assistantHeaderPrintedForTask = null;
    this._abortRequested = false;
    this._abortSummaryPrinted = false;
    this._taskInputBuffer = '';
    this._lastIntermediateContent = null;
    this._lastIntermediateContentKey = null;
    this._lastRenderedContent = null;
    this._lastRenderedContentKey = null;
    this._renderedContentHistory = [];
    let toolCallCount = 0;
    const previousCallbacks = {
      onToolStart: this.session.agent.onToolStart,
      onToolEnd: this.session.agent.onToolEnd,
      onResponse: this.session.agent.onResponse,
      onContentDelta: this.session.agent.onContentDelta,
      onIntermediateContent: this.session.agent.onIntermediateContent,
      onIterationStart: this.session.agent.onIterationStart,
      onIterationEnd: this.session.agent.onIterationEnd,
      onStatus: this.session.agent.onStatus,
      onStreamProgress: this.session.agent.onStreamProgress,
    };

    printUserMessage(this, this.currentTask);
    console.log(chalk.hex(this.theme.muted)('  Ctrl+C to cancel'));
    this._activity = createActivityIndicator(this);
    this._activity.resume('Thinking');

    this.session.agent.onIterationStart = (iteration) => {
      printIterationLabel(this, this.session.agent.formatIterationLabel?.() || iteration);
    };
    this.session.agent.onToolStart = (toolName, args) => {
      toolCallCount++;
      printEnhancedToolCallStart(this, toolName, args, toolCallCount, startTime);
      previousCallbacks.onToolStart?.(toolName, args);
    };
    this.session.agent.onToolEnd = (toolName, result) => {
      printEnhancedToolCallEnd(this, toolName, result, startTime, toolCallCount);
      previousCallbacks.onToolEnd?.(toolName, result);
    };
    this.session.agent.onResponse = previousCallbacks.onResponse || null;
    this.session.agent.onStreamProgress = this._createStreamProgressHandler();
    this._streamRenderer = createStreamingRenderer(this);
    this.session.agent.onContentDelta = (delta) => {
      this._streamRenderer?.write(delta);
    };
    this.session.agent.onIntermediateContent = (content) => {
      if (this._streamRenderer?.active) {
        this._streamRenderer.commitIntermediate(content);
        return;
      }
      printIntermediateContent(this, content);
    };
    this.session.agent.onStatus = ({ type, message }) => {
      const f = type === 'compaction'
        ? chalk.hex(this.theme.accent)
        : type === 'retry'
          ? chalk.hex(this.theme.warning)
          : chalk.hex(this.theme.muted);
      this._streamRenderer?.clearLive?.();
      const print = () => console.log(f(`  ${message}`));
      if (this._activity) this._activity.around(print); else print();
    };

    const abortHandlerState = this._setupTaskAbortHandler();

    try {
      await this._beginTurnCheckpoint(this.currentTask);
      this.session.agent.pushMessage(multimodalMsg);
      const result = await this.session.agent.run();
      this._activity?.dispose();
      this._activity = null;
      const duration = Date.now() - startTime;
      const finalResponse = deduplicateResponse(result.response || '');

      let renderedResponse = false;
      let streamRenderedSomething = false;
      if (this._streamRenderer) {
        streamRenderedSomething = this._streamRenderer._rendered === true;
        renderedResponse = streamFinishHandled(this._streamRenderer.finish(finalResponse));
      }
      if (!renderedResponse && finalResponse?.trim()) {
        renderedResponse = printPendingFinalResponse(this, finalResponse, streamRenderedSomething);
      }
      if (!renderedResponse) {
        console.log(chalk.hex(this.theme.warning)('\n  Agent completed but produced no text response. The model may have returned empty content.'));
        console.log(chalk.hex(this.theme.muted)('  Try rephrasing your request or using a different model.'));
      }
      await printEnhancedTaskSummary(this, result, duration);

      // Reconcile cli.totalCost from client's actual cost tracking
      const clientStats = this.session?.agent?.client?.getStats?.();
      this.totalCost = clientStats?.totalCost ?? this.totalCost;

      if (this.state?.stats) {
        this.state.stats.totalTasks++;
        this.state.stats.totalTokens += result.stats?.totalTokensUsed || 0;
        this.state.stats.totalCost = this.totalCost;
      }
      this.history.push({
        type: 'agent', task: this.currentTask,
        iterations: result.iterations,
        toolsUsed: result.stats.toolExecutions,
        timestamp: new Date().toISOString(),
        duration,
      });
      if (this.history.length > this.maxHistorySize) {
        this.history = this.history.slice(-this.maxHistorySize);
      }
      await this.saveState();
    } catch (error) {
      this._activity?.dispose();
      this._activity = null;
      if (error.name === 'AgentAbortError' || error.name === 'AbortError' || this._abortRequested) {
        this._printAbortSummary();
      } else {
        showSmartError('task_execution', {
          message: error.message,
          task: this.currentTask,
          suggestions: generateErrorSuggestions(error, this.currentTask),
          errorData: error.details || error.stack || null,
        });
      }
    } finally {
      this._teardownTaskAbortHandler(abortHandlerState);
      this._activity?.dispose();
      this._activity = null;
      Object.assign(this.session.agent, previousCallbacks);
      this._streamRenderer?.dispose?.();
      this._streamRenderer = null;
      this.currentTask = null;
      this.taskStartTime = null;
    }
  }

  // ── Simple Chat (No Tools) ───────────────────────────────────

  async runChat(message) {
    const startTime = Date.now();
    let succeeded = false;

    this.taskStartTime = startTime;
    this.currentTask = message;
    this._abortRequested = false;
    this._abortSummaryPrinted = false;
    this._taskInputBuffer = '';
    this._chatAbortController = new AbortController();
    const abortHandlerState = this._setupTaskAbortHandler();

    this._activity = createActivityIndicator(this);
    this._activity.resume('Thinking');
    const onProgress = this._createStreamProgressHandler();

    try {
      await this._runChatBody(message, startTime, onProgress, (ok) => { succeeded = ok; });
    } finally {
      this._teardownTaskAbortHandler(abortHandlerState);
      this._chatAbortController = null;
      this.currentTask = null;
      this.taskStartTime = null;
    }

    this._activity?.dispose();
    this._activity = null;

    const duration = Date.now() - startTime;
    if (succeeded) {
      this.history.push({ type: 'chat', task: message, timestamp: new Date().toISOString(), duration });
      if (this.history.length > this.maxHistorySize) {
        this.history = this.history.slice(-this.maxHistorySize);
      }
      await this.saveState();
    }
    console.log(chalk.dim(`  ${duration}ms`));
  }

  async _runChatBody(message, startTime, onProgress, setSucceeded) {
    let succeeded = false;
    if (this.streaming) {
      const streamRenderer = createStreamingRenderer(this);
      this._streamRenderer = streamRenderer;
      try {
        const stream = this.session.agent.client.chatStream(
          this.session.agent.messages.concat([{ role: 'user', content: message }]),
          { model: this.session.agent.model, signal: this._chatAbortController?.signal }
        );

        let fullContent = '';
        let sawToolCalls = false;
        let lastUsage = null;
        for await (const chunk of stream) {
          if (chunk.type === 'content') {
            fullContent += chunk.content;
            streamRenderer.write(chunk.content);
          }
          else if (chunk.type === 'tool_calls') { sawToolCalls = true; }
          else if (chunk.type === 'done') {
            lastUsage = chunk.usage;
            this.session.agent.updateUsageStats(chunk.usage);
            if (chunk.interrupted) {
              this._streamRenderer?.clearLive?.();
              console.log(chalk.hex(this.theme.warning)('  ⚠ Connection dropped before the response finished — it may be incomplete.'));
            }
          } else if (chunk.type === 'retry') {
            onProgress(chunk);
            this._streamRenderer?.clearLive?.();
            const note = () => console.log(chalk.hex(this.theme.warning)(`  Connection stalled — retrying (${chunk.attempt}/${chunk.max})`));
            if (this._activity) this._activity.around(note); else note();
          } else if (chunk.type === 'reasoning' || chunk.type === 'tool_progress') {
            onProgress(chunk);
          }
        }

        let displayContent = fullContent;
        if (displayContent && hasXmlToolCalls(displayContent)) {
          displayContent = parseXmlToolCalls(displayContent).cleanContent;
        }
        if (typeof displayContent !== 'string') {
          displayContent = displayContent == null ? '' : String(displayContent);
        }
        if (sawToolCalls && !displayContent.trim()) {
          displayContent = '[Model returned tool calls in chat mode; suppressed from regular chat output.]';
        }
        if (!displayContent.trim() && !sawToolCalls) {
          displayContent = '[Model returned an empty response.]';
        }

        this._activity?.dispose();
        streamRenderer.finish(displayContent, lastUsage);
        this.session.agent.pushMessage({ role: 'user', content: message });
        this.session.agent.pushMessage({ role: 'assistant', content: displayContent });
        succeeded = true;
      } catch (error) {
        this._activity?.dispose();
        streamRenderer.dispose();
        if (error.name === 'AbortError' || this._abortRequested) {
          this._printAbortSummary();
        } else {
          console.log(chalk.red(`\n✗ ${error.message}`));
          if (error.suggestion) console.log(chalk.hex(this.theme.muted)(`  ${error.suggestion}`));
        }
      } finally {
        this._streamRenderer = null;
      }
    } else {
      try {
        const result = await this.session.agent.chat(message);
        this._activity?.dispose();
        const rendered = printAIResponse(this, result.content);
        if (!rendered) {
          console.log(chalk.yellow('\n  ⚠ Model returned an empty response. Try rephrasing or using a different model.'));
        }
        succeeded = true;
      } catch (error) {
        this._activity?.dispose();
        console.log(chalk.red(`  ✗ Error: ${error.message}`));
      }
    }
    setSucceeded(succeeded);
  }

  _createStreamProgressHandler() {
    let lastLabel = '';
    return (chunk) => {
      const activity = this._activity;
      if (!activity) return;
      let label = null;
      if (chunk.type === 'reasoning') {
        label = 'Reasoning';
      } else if (chunk.type === 'tool_progress') {
        const size = chunk.chars >= 1000 ? `${(chunk.chars / 1000).toFixed(1)}k chars` : `${chunk.chars} chars`;
        label = `Preparing ${chunk.name}${chunk.chars > 0 ? ` (${size})` : ''}`;
      } else if (chunk.type === 'retry') {
        label = `Reconnecting (${chunk.attempt}/${chunk.max})`;
      }
      if (label && label !== lastLabel) {
        lastLabel = label;
        activity.setLabel(label);
      }
    };
  }

  _abortCurrentTask() {
    if (!this.currentTask || this._abortRequested) return false;
    this._abortRequested = true;
    try { this._chatAbortController?.abort(); } catch { /* best-effort abort */ }
    try { this.session?.agent?.abort?.(); } catch { /* best-effort abort */ }
    try { this.session?.subagentManager?.abort?.(); } catch { /* best-effort abort */ }
    try { ProcessManager.killAll(); } catch { /* best-effort process cleanup */ }
    return true;
  }

  _setupTaskAbortHandler() {
    const state = {
      dataHandler: null,
      wasRaw: process.stdin.isRaw,
      changedRawMode: false,
    };

    if (!process.stdin.isTTY) return state;

    if (process.platform === 'win32' && !process.stdin.isRaw) {
      try {
        process.stdin.setRawMode(true);
        state.changedRawMode = true;
      } catch {
        state.changedRawMode = false;
      }
    }

    process.stdin.resume();
    state.dataHandler = (data) => {
      if (!data || data.length === 0) return;
      if (data[0] === 0x03) {
        this._abortCurrentTask();
        return;
      }

      this._taskInputBuffer += data.toString('utf8');
      if (this._taskInputBuffer.length > 128) {
        this._taskInputBuffer = this._taskInputBuffer.slice(-128);
      }

      const lines = this._taskInputBuffer.split(/\r?\n/);
      this._taskInputBuffer = lines.pop() || '';
      for (const line of lines) {
        const command = line.trim().toLowerCase();
        if (command === '/stop' || command === '/abort' || command === '/cancel') {
          this._abortCurrentTask();
        }
      }
    };
    process.stdin.on('data', state.dataHandler);
    return state;
  }

  _teardownTaskAbortHandler(state = {}) {
    if (state.dataHandler) {
      process.stdin.removeListener('data', state.dataHandler);
    }
    if (process.stdin.isTTY && state.changedRawMode && !state.wasRaw) {
      try { process.stdin.setRawMode(false); } catch { /* may fail if stream closed */ }
    }
  }

  /** Temporarily detach the Ctrl+C / '/stop' stdin listener (used by the approval prompt). */
  _suspendTaskAbortHandler() {
    const handlers = process.stdin.listeners('data');
    for (const handler of handlers) process.stdin.removeListener('data', handler);
    return { handlers };
  }

  _resumeTaskAbortHandler(state) {
    if (!state?.handlers) return;
    for (const handler of state.handlers) {
      if (!process.stdin.listeners('data').includes(handler)) process.stdin.on('data', handler);
    }
  }

  _printAbortSummary() {
    if (this._abortSummaryPrinted) return;
    this._abortSummaryPrinted = true;
    const elapsed = this.taskStartTime ? Date.now() - this.taskStartTime : 0;
    const iterations = this.session?.agent?.iterationCount || 0;
    const tools = this.session?.agent?.performanceMetrics?.totalToolCalls || 0;
    console.log(chalk.hex(this.theme.warning)(
      `\n  ⏹ stopped · ${formatDuration(elapsed)} · ${iterations} iterations · ${tools} tools`
    ));
  }

  // ── Command Handler ──────────────────────────────────────────

  async handleCommand(cmd) {
    const { name: command, args: argStr } = parseCommand(cmd);

    switch (command) {
      case 'exit': case 'quit': case 'q':
        this.stopAutoSave();
        if (this.autoSave) {
          try { this._syncSessionCostMeta(); await this.session.save(); this.lastSaveTime = Date.now(); console.log(chalk.dim('  session auto-saved')); } catch { /* save on exit is best-effort */ }
        }
        return false;

      case 'agent':
        if (argStr) { this.taskCount++; await this.runAgentTask(argStr); }
        else { console.log(chalk.gray('Usage: /agent <task>')); }
        break;

      case 'chat':
        if (argStr) { await this.runChat(argStr); }
        else { console.log(chalk.gray('Usage: /chat <message>')); }
        break;

      case 'stop': case 'abort': case 'cancel':
        if (this._abortCurrentTask()) {
          this._printAbortSummary();
          this.currentTask = null;
          this.taskStartTime = null;
        } else {
          console.log(chalk.hex(this.theme.muted)('  No task is running'));
        }
        break;

      case 'model':
        if (argStr) {
          const modelInfo = this.modelBrowser?.getModel(argStr);
          if (!modelInfo) {
            console.log(chalk.yellow(`⚠ Model not found: ${argStr}`));
            console.log(chalk.gray('  Use /model (no args) to browse available models.'));
          } else {
            const synced = this.syncSessionModelState(argStr);
            await this.modelBrowser.addRecent(argStr);
            console.log(chalk.green(`✓ Model: ${chalk.cyan(argStr)} ${chalk.gray(`(${formatCompactNumber(synced.contextLength || 0)} ctx)`)}`));
          }
        } else { await this.changeModel(); }
        break;

      case 'stream':
        this.streaming = !this.streaming;
        this.session.agent.streaming = this.streaming;
        console.log(chalk.green(`✓ Chat streaming ${this.streaming ? 'enabled' : 'disabled'}`));
        break;

      case 'verbose':
        this.verbose = !this.verbose;
        this.session.agent.verbose = this.verbose;
        console.log(chalk.green(`✓ Verbose ${this.verbose ? 'enabled' : 'disabled'}`));
        break;

      case 'render':
        if (!this.state.preferences) this.state.preferences = {};
        this.state.preferences.renderMarkdown = !this.isMarkdownEnabled();
        await this.saveState();
        console.log(chalk.green(`✓ Markdown rendering ${this.state.preferences.renderMarkdown ? 'enabled' : 'disabled'}`));
        break;

      case 'tools': showTools(this); break;
      case 'stats': showStats(this); break;
      case 'agents': showAgents(this); break;
      case 'clear': this.session.agent.clear(); console.log(chalk.green('✓ Conversation cleared')); break;
      case 'new': case 'reset': await resetSession(this); break;
      case 'save': await saveSession(this); break;
      case 'load': await loadSession(this); break;
      case 'resume': await resumeSessionCommand(this, argStr); break;
      case 'mode': case 'permissions': {
        const requested = argStr.trim();
        if (requested === 'list' || requested === '?') {
          for (const m of PERMISSION_MODE_CYCLE) {
            const marker = m === (this.permissionMode || 'ask') ? chalk.hex(this.theme.accent)('●') : ' ';
            console.log(`  ${marker} ${m.padEnd(13)}${chalk.hex(this.theme.muted)(describePermissionMode(m))}`);
          }
        } else {
          this.setPermissionMode(requested || undefined);
        }
        break;
      }
      case 'history': showHistory(this); break;
      case 'cost': showCost(this); break;
      case 'context': showContext(this); break;
      case 'session': await handleSessionCommand(this, argStr); break;
      case 'undo': await handleUndo(this); break;
      case 'diff': await handleDiff(this); break;
      case 'export': await handleExport(this); break;
      case 'paste': await this.handlePaste(); break;
      case 'doctor': await this.runDoctor(); break;
      case 'templates': await this.showTemplates(); break;
      case 'help': showHelp(this, await this._listExtendedCommands()); break;
      case 'skills': await handleSkillsCommand(this.workingDir, argStr); break;
      default:
        if (await this._handleExtendedCommand(command, argStr)) break;
        console.log(chalk.yellow(`⚠ Unknown: /${command}. Type /help`));
    }

    return true;
  }

  // ── Model Selection ──────────────────────────────────────────

  async selectModel() {
    console.log('');

    if (this.modelBrowser.recents.length > 0) {
      let recentModel = this.modelBrowser.recents[0];
      let modelInfo = this.modelBrowser.getModel(recentModel);

      if (recentModel && !modelInfo && this.modelBrowser.models.length > 0) {
        await this.modelBrowser.removeRecent(recentModel);
        recentModel = this.modelBrowser.recents[0];
        modelInfo = recentModel ? this.modelBrowser.getModel(recentModel) : null;
      }

      if (recentModel && modelInfo) {
        const { useRecent } = await promptWithTerminalReset([{
          type: 'confirm',
          name: 'useRecent',
          message: `Use recent model: ${chalk.cyan(recentModel)}${modelInfo ? chalk.gray(` (${modelInfo.provider})`) : ''}?`,
          default: true,
        }]);
        if (useRecent) return recentModel;
      }
    }

    const modelId = await this.modelBrowser.pickModel();
    if (modelId) {
      await this.modelBrowser.addRecent(modelId);
      return modelId;
    }

    if (this.modelBrowser.models.length > 0) {
      const fallback = this.modelBrowser.models[0].id;
      console.log(chalk.yellow(`  no model selected, using: ${fallback}`));
      return fallback;
    }

    throw new Error('No models available. Check your API key and internet connection.');
  }

  async changeModel() {
    const modelId = await this.modelBrowser.pickModel({ currentModel: this.session.agent.model });
    if (modelId) {
      const synced = this.syncSessionModelState(modelId);
      await this.modelBrowser.addRecent(modelId);
      const modelInfo = this.modelBrowser.getModel(modelId);
      const contextLength = synced?.contextLength || modelInfo?.contextLength || 0;
      const inputCost = modelInfo?.inputPrice || 0;
      const outputCost = modelInfo?.outputPrice || 0;

      console.log(chalk.hex(this.theme.success)(`  ✓ model ${modelId.split('/').pop()}`));
      console.log(chalk.hex(this.theme.muted)(`  ${formatCompactNumber(contextLength)} ctx · $${inputCost.toFixed(2)}/M input · $${outputCost.toFixed(2)}/M output`));
    }
  }

  // ── Doctor & Templates ───────────────────────────────────────

  async runDoctor() {
    console.log(chalk.hex(this.theme.accent)('\n  running health checks\n'));
    const results = [];
    for (const [key, check] of Object.entries(HEALTH_CHECKS)) {
      const checkSpinner = spinner(chalk.gray(check.name));
      try {
        const result = await check.check(this.session);
        checkSpinner.stop();
        const icon = result.status === 'healthy' ? chalk.green('✓') :
                     result.status === 'warning' ? chalk.yellow('⚠') : chalk.red('✗');
        console.log(`${icon} ${chalk.white(check.name)}: ${result.message}`);
        if (result.details) console.log(chalk.dim(`  └─ ${result.details}`));
        results.push({ check: key, ...result });
      } catch (error) {
        checkSpinner.error(chalk.red(`${check.name}: ${error.message}`));
        results.push({ check: key, status: 'error', message: error.message });
      }
    }

    const healthy = results.filter(r => r.status === 'healthy').length;
    const warnings = results.filter(r => r.status === 'warning').length;
    const errors = results.filter(r => r.status === 'error').length;

    console.log('');
    console.log(`  ${chalk.green(`✓ ${healthy} healthy`)}${warnings > 0 ? ` · ${chalk.yellow(`${warnings} warnings`)}` : ''}${errors > 0 ? ` · ${chalk.red(`✗ ${errors} errors`)}` : ''}`);
  }

  async showTemplates() {
    const choices = Object.entries(WORKFLOW_TEMPLATES).map(([key, tmpl]) => ({
      name: `${tmpl.name} - ${chalk.gray(tmpl.description)}`,
      value: key,
    }));
    choices.push({ name: chalk.gray('Cancel'), value: null });

    const { template } = await promptWithTerminalReset([{
      type: 'list', name: 'template',
      message: 'Select a workflow template:', choices,
    }]);

    if (!template) return;
    const tmpl = WORKFLOW_TEMPLATES[template];

    console.log('');
    console.log(chalk.hex(this.theme.accent)(`  ${tmpl.name.replace(/^[^\w]+ /, '')}`));
    console.log(chalk.hex(this.theme.muted)(`  ${tmpl.description}`));
    tmpl.steps.forEach((s, i) => console.log(`  ${chalk.hex(this.theme.accent)(String(i + 1) + '.')} ${s}`));

    const { shouldRun } = await promptWithTerminalReset([{
      type: 'confirm', name: 'shouldRun',
      message: `Run ${tmpl.name} now?`, default: true,
    }]);

    if (!shouldRun) { console.log(chalk.gray('Cancelled.')); return; }
    await this.runAgentTask(tmpl.prompt);
  }

  async gracefulShutdown() {
    this.stopAutoSave();

    if (this.sessionSaveInFlight) {
      try {
        await this.sessionSaveInFlight;
      } catch {
        // Ignore pending auto-save failures during shutdown.
      } finally {
        this.sessionSaveInFlight = null;
      }
    }
    if (this.session) {
      try {
        this._syncSessionCostMeta();
        await this.session.save();
      } catch {
        // Ignore best-effort save failures during shutdown.
      }

      // Full cleanup: abort subagents, stop timers, clear in-flight requests
      try {
        this.session.cleanup();
      } catch {
        // Ignore cleanup failures during shutdown.
      }

      try {
        await this.session.agent?.client?.close?.();
      } catch {
        // Ignore cleanup failures during shutdown.
      }
    }
  }

  // ── State Delegation ─────────────────────────────────────────

  async loadState() { await loadState(this); }
  async saveState() { await saveState(this); }
  showSmartError(errorType, details) { showSmartError(errorType, details); }
  generateErrorSuggestions(error, task) { return generateErrorSuggestions(error, task); }
  deduplicateResponse(content) { return deduplicateResponse(content); }
}

// ═══════════════════════════════════════════════════════════════════
// 🚀 Entry Point
// ═══════════════════════════════════════════════════════════════════

export async function runCLI(options = {}) {
  const cli = new CLI({
    workingDir: process.cwd(),
    autoSave: true,
    ...options,
  });

  const signalHandler = async (signal) => {
    if (signal === 'SIGINT' && cli.currentTask) {
      cli._abortCurrentTask();
      return;
    }
    console.log(chalk.yellow(`\n⚠ Received ${signal}. Cleaning up...`));
    process.off('SIGINT', signalHandler);
    process.off('SIGTERM', signalHandler);
    await cli.gracefulShutdown();
    process.exit(0);
  };

  process.on('SIGINT', signalHandler);
  process.on('SIGTERM', signalHandler);

  process.on('uncaughtException', (error) => {
    logger.error('Uncaught exception', { message: error.message, stack: process.env.DEBUG ? error.stack : undefined });
    // Don't exit — try to continue
  });

  process.on('unhandledRejection', (reason) => {
    logger.error('Unhandled rejection', { message: reason?.message || reason, stack: process.env.DEBUG ? reason?.stack : undefined });
    // Don't exit — try to continue
  });

  process.on('SIGPIPE', () => {
    process.exit(0); // Clean exit on broken pipe
  });

  try {
    await cli.start();
  } finally {
    process.off('SIGINT', signalHandler);
    process.off('SIGTERM', signalHandler);
    await cli.gracefulShutdown();
  }
}

const __filename = fileURLToPath(import.meta.url);
const argvPath = process.argv[1] ? path.resolve(process.argv[1]) : '';

let resolvedFilename = __filename;
let resolvedArgv = argvPath;
try { if (fs.existsSync(__filename)) resolvedFilename = fs.realpathSync(__filename); } catch { /* realpath may fail on broken symlinks */ }
try { if (argvPath && fs.existsSync(argvPath)) resolvedArgv = fs.realpathSync(argvPath); } catch { /* realpath may fail on broken symlinks */ }

const args = process.argv.slice(2);
const parsedArgs = parseCliArgs(args);
const startupPermissionMode = resolvePermissionMode(parsedArgs, { headless: parsedArgs.print });
const allowFullAccess = startupPermissionMode === 'auto' || process.env.OPENAGENT_FULL_ACCESS === 'true';
const perfLogging = parsedArgs.perf || process.env.OPENAGENT_PERF === 'true';
const permissions = { allowFileDelete: true, allowFullAccess };

// Handle --help / -h
if (parsedArgs.help) {
  console.log(`
  \x1b[1mOpenAgent\x1b[0m v0.1.20 — AI agent with 400+ models & tool support

  \x1b[1mUsage:\x1b[0m
    openagent [options]              Start interactive CLI
    openagent -p "<prompt>" [opts]   Run headless (non-interactive) and exit
    openagent skills <command>       Manage skills

  \x1b[1mHeadless:\x1b[0m
    -p, --print <prompt>             Run one prompt non-interactively (stdin is prepended as context)
    --output-format <fmt>            text | json | stream-json (default: text)
    --max-turns <n>                  Cap agent iterations
    --quiet, -q                      Suppress progress logs on stderr

  \x1b[1mSession & model:\x1b[0m
    -c, --continue                   Resume the most recent session in this directory
    -r, --resume [id]                Resume a session by id (no id: interactive picker)
    -m, --model <id>                 Model id (e.g. anthropic/claude-sonnet-4.5, ollama/qwen3)
    --cwd <dir>                      Working directory (default: current directory)

  \x1b[1mPermissions:\x1b[0m
    --permission-mode <mode>         read-only | plan | ask | accept-edits | auto
                                     (headless default: accept-edits; "ask" auto-denies headless)
    --allowed-tools <rules>          Comma-separated allow rules, e.g. "read_file,exec(npm test:*)"
    --disallowed-tools <rules>       Comma-separated deny rules, e.g. "exec(git push:*)"
    --full-access                    Alias for --permission-mode auto
    --trust-project                  Apply this folder's .openagent config (allow rules, default mode,
                                     hooks, providers.json, plugins) for this run; otherwise it is
                                     ignored until you trust the folder

  \x1b[1mServers:\x1b[0m
    --daemon                         Run as headless gateway server (sessions default to accept-edits)
    --companion                      Start companion WebSocket server alongside CLI
    --port <number>                  Port for daemon/companion (default: daemon=3000, companion=3200)
    --host <address>                 Bind address (default: 127.0.0.1; others need a token)
    --channels <list>                Daemon channels (comma-separated: http, stdio)
    --perf                           Enable per-iteration performance logging
    -h, --help                       Show this help message

  \x1b[1mEnvironment:\x1b[0m
    OPENROUTER_API_KEY               Your OpenRouter API key
    OPENAGENT_MODEL                  Default model for headless runs
    OPENAGENT_HOME                   User config folder (default: ~/.openagent)
    OPENAGENT_FULL_ACCESS=true       Same as --full-access
    OPENAGENT_TRUST_PROJECT=1        Same as --trust-project (e.g. for CI)
    OPENAGENT_PERF=true              Same as --perf
    GATEWAY_AUTH_TOKEN               Bearer token for --daemon (required off 127.0.0.1)
    GATEWAY_CORS_ORIGINS             Browser origins allowed to call --daemon (comma-separated)
    OPENAGENT_COMPANION_TOKEN        Token for --companion (required off 127.0.0.1)

  \x1b[1mExamples:\x1b[0m
    openagent                                    Start interactive session
    openagent -c                                 Continue the last session
    openagent -p "explain src/cli.js"            One-shot answer on stdout
    git diff | openagent -p "review this" --output-format json
    openagent -p "fix failing tests" --allowed-tools "exec(npm test:*)" --max-turns 20
    openagent --daemon --port 8080               Run as gateway on 127.0.0.1:8080
    openagent skills list                        List available skills

  Exit codes: 0 success · 1 error · 2 bad arguments. See docs/HEADLESS.md.
`);
  process.exit(0);
}

if (resolvedArgv && resolvedFilename === resolvedArgv) {
  const cliOptions = {
    allowFullAccess,
    perfLogging,
    permissions,
    permissionMode: startupPermissionMode,
    allowedTools: parsedArgs.allowedTools,
    disallowedTools: parsedArgs.disallowedTools,
    model: parsedArgs.model,
    resume: parsedArgs.resume,
    continueSession: parsedArgs.continue,
    trustProject: parsedArgs.trustProject,
    ...(parsedArgs.cwd && { workingDir: path.resolve(parsedArgs.cwd) }),
  };

  if (parsedArgs.print) {
    // Headless mode: no banner, spinners or ANSI UI. Exit code reflects the outcome.
    import('./cli/headless.js')
      .then(({ runHeadless }) => runHeadless(parsedArgs))
      .then((code) => { process.exitCode = code; })
      .catch((error) => {
        process.stderr.write(`openagent: ${error?.message || error}\n`);
        process.exitCode = 1;
      })
      .finally(() => {
        // Lingering handles (MCP connections, timers) must not keep a headless run alive.
        setTimeout(() => process.exit(process.exitCode ?? 0), 50).unref?.();
      });

  } else if (parsedArgs.errors.length > 0) {
    process.stderr.write(`openagent: ${parsedArgs.errors.join('; ')}\nRun "openagent --help" for usage.\n`);
    process.exit(EXIT_BAD_ARGS);

  } else if (parsedArgs.cwd && !fs.existsSync(path.resolve(parsedArgs.cwd))) {
    process.stderr.write(`openagent: --cwd directory does not exist: ${path.resolve(parsedArgs.cwd)}\n`);
    process.exit(EXIT_BAD_ARGS);

  // Handle --daemon flag: run as headless gateway server
  } else if (parsedArgs.daemon) {
    const daemonPort = parseInt(parsedArgs.port, 10) || undefined;
    const daemonChannels = parsedArgs.channels || undefined;
    const daemonDir = path.resolve(parsedArgs.cwd || process.cwd());

    if (parsedArgs.trustProject) {
      trustFolderForSession(daemonDir);
    } else if (!isFolderTrusted(daemonDir)) {
      const ignored = findProjectConfig(daemonDir);
      if (ignored.length > 0) process.stderr.write(`${formatUntrustedNotice(daemonDir, ignored)}\n`);
    }

    import('./gateway/GatewayDaemon.js').then(({ GatewayDaemon }) => {
      const daemon = new GatewayDaemon({
        ...(daemonPort && { port: daemonPort }),
        ...(parsedArgs.host && { host: parsedArgs.host }),
        ...(daemonChannels && { channels: daemonChannels.split(',').map(s => s.trim()).filter(Boolean) }),
        sessionDefaults: {
          workingDir: daemonDir,
          allowFullAccess,
          permissions,
          ...(startupPermissionMode && { permissionMode: startupPermissionMode }),
          ...(parsedArgs.model && { model: parsedArgs.model }),
          allowedTools: parsedArgs.allowedTools,
          disallowedTools: parsedArgs.disallowedTools,
        },
      });
      return daemon.start();
    }).catch((error) => {
      logger.error('Fatal error', { message: error.message });
      process.exit(1);
    });

  // Handle --companion flag: start companion WebSocket server alongside CLI
  } else if (parsedArgs.companion) {
    const companionPort = parseInt(parsedArgs.port, 10) || 3200;

    import('./gateway/CompanionServer.js').then(async ({ CompanionServer }) => {
      const companion = new CompanionServer({ port: companionPort, ...(parsedArgs.host && { host: parsedArgs.host }) });
      await companion.start();
      // Mirror whichever session the CLI is using (new, resumed or switched)
      await runCLI({ ...cliOptions, onSessionChange: (session) => companion.attachSession(session) });
    }).catch((error) => {
      logger.error('Fatal error', { message: error.message });
      process.exit(1);
    });

  // Handle shell subcommands (e.g., openagent skills list)
  } else if (parsedArgs.subcommand === 'skills') {
    handleShellSkillsCommand(process.cwd(), parsedArgs.subcommandArgs).catch((error) => {
      logger.error('Fatal error', { message: error.message });
      process.exit(1);
    });
  } else {
    runCLI(cliOptions).catch((error) => {
      logger.error('Fatal error', { message: error.message });
      process.exit(1);
    });
  }
}

export default CLI;
