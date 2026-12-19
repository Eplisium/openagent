/**
 * 🧬 Prompt Evolution Engine — Auto-refines agent prompts from execution outcomes
 * 
 * Analyzes OutcomeTracker data to identify failure patterns and automatically
 * injects corrective guidance into skill/specialization prompts.
 * 
 * This is the core of Hermes-style self-improvement: the agent learns from
 * its own mistakes and gets better over time.
 */

import fs from '../utils/fs-compat.js';
import path from 'path';

/**
 * Failure categories and the fixed lesson each one becomes. Raw failure text is
 * never stored or injected: error messages can echo tool output, web pages or
 * file contents, and lessons are fed into every later system prompt.
 * Order matters: the first matching pattern wins.
 */
const FAILURE_LESSONS = [
  ['rate_limit', /rate.?limit|too many requests|\b429\b/i,
    'Provider rate limits were hit: keep requests and retries lean, and back off instead of retrying immediately.'],
  ['context_length', /context (length|window)|maximum context|too many tokens|token limit/i,
    'The model context overflowed: read only the parts of files you need and keep tool output small.'],
  ['timeout', /timed? ?out/i,
    'A step timed out: break long work into smaller steps and avoid long-running or blocking commands.'],
  ['edit_mismatch', /edit mismatch|text not found/i,
    'An edit did not match the file: re-read it and copy the exact current text before editing.'],
  ['permission', /permission|eacces|eperm|forbidden|denied|\b403\b/i,
    'An action was not permitted: stay inside the allowed directories and check permissions before retrying.'],
  ['not_found', /enoent|not found|no such file|\b404\b/i,
    'Something that was referenced did not exist: verify paths, names and URLs (list or read first) before using them.'],
  ['network', /network|fetch failed|econn\w*|enotfound|eai_again|socket hang up/i,
    'A network request failed: check that the service is reachable and handle connection errors gracefully.'],
  ['parse', /parse|json|unexpected token|syntax ?error/i,
    'Structured data failed to parse: validate JSON and tool arguments before using them.'],
  ['budget', /budget|cost|insufficient credits|\b402\b|max(imum)? iterations/i,
    'A budget or iteration limit was reached: plan first and keep each step focused.'],
];
const UNKNOWN_FAILURE = {
  category: 'unknown',
  lesson: 'A task failed for an unclassified reason: verify assumptions and check each tool result before moving on.',
};
const MAX_LESSON_LENGTH = 200;

/**
 * Map a failure reason to a fixed category and lesson.
 * @param {string} [reason]
 * @returns {{category: string, lesson: string}}
 */
export function categorizeFailure(reason) {
  const text = String(reason ?? '');
  const match = FAILURE_LESSONS.find(([, pattern]) => pattern.test(text));
  return match ? { category: match[0], lesson: match[2] } : { ...UNKNOWN_FAILURE };
}

/** Explicit lessons: one plain line, control characters stripped, length capped. */
function cleanLesson(text) {
  const line = String(text ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return line.length > MAX_LESSON_LENGTH ? `${line.slice(0, MAX_LESSON_LENGTH - 1)}…` : line;
}

/**
 * Re-derive a persisted learning, so raw text saved by older versions
 * ("Avoid: <error message>") never reaches a prompt.
 */
function sanitizeLearning(learning) {
  if (!learning || typeof learning !== 'object') return null;
  const text = String(learning.text ?? '');
  if (learning.category === 'lesson' || (!learning.category && !text.startsWith('Avoid: '))) {
    const lesson = cleanLesson(text);
    return lesson ? { ...learning, category: 'lesson', text: lesson } : null;
  }
  const known = FAILURE_LESSONS.find(([category]) => category === learning.category);
  const failure = known
    ? { category: known[0], lesson: known[2] }
    : (learning.category ? { ...UNKNOWN_FAILURE } : categorizeFailure(text.slice('Avoid: '.length)));
  return { ...learning, category: failure.category, text: failure.lesson };
}

export class PromptEvolutionEngine {
  /**
   * @param {import('./OutcomeTracker.js').OutcomeTracker} outcomeTracker
   * @param {object} options
   * @param {string} options.evolutionsDir - Directory to store evolved prompts
   */
  constructor(outcomeTracker, options = {}) {
    this.tracker = outcomeTracker;
    this.evolutionsDir = options.evolutionsDir || path.join(
      process.env.OPENAGENT_HOME || path.join(process.env.HOME || process.env.USERPROFILE, '.openagent'),
      'evolutions'
    );
    this.evolutionsFile = path.join(this.evolutionsDir, 'evolutions.json');

    /** @type {Map<string, Evolution>} */
    this.evolutions = new Map();
    this._loaded = false;
  }

  /**
   * Load existing evolutions from disk
   */
  async load() {
    if (this._loaded) return;

    try {
      if (await fs.pathExists(this.evolutionsFile)) {
        const data = await fs.readJson(this.evolutionsFile);
        if (Array.isArray(data)) {
          for (const e of data) {
            if (!e || typeof e.key !== 'string') continue;
            e.learnings = (Array.isArray(e.learnings) ? e.learnings : []).map(sanitizeLearning).filter(Boolean);
            e.augmentation = this._buildAugmentation(e.learnings);
            this.evolutions.set(e.key, e);
          }
        }
      }
    } catch {
      // Start fresh
    }

    this._loaded = true;
  }

  /**
   * Analyze outcomes and generate prompt augmentations for a specific context
   * @param {object} context
   * @param {string} context.skill - Active skill name
   * @param {string} context.specialization - Active specialization
   * @param {string} context.taskType - Current task type
   * @returns {string} - Prompt augmentation text to inject
   */
  analyze(context = {}) {
    const parts = [];

    // 1. Check for recurring failure patterns
    const failurePatterns = this.tracker.getTopFailurePatterns(5);
    if (failurePatterns.length > 0) {
      const relevant = failurePatterns.filter(p => p.count >= 3);
      if (relevant.length > 0) {
        parts.push('## ⚠️ Known Failure Patterns (from past experience)');
        for (const p of relevant) {
          // Category and count only: examples are raw error messages / task text
          const category = String(p.category).replace(/[^\w -]/g, '').slice(0, 40);
          parts.push(`- **${category}** (${p.count} occurrences): Be extra careful with this error type.`);
        }
        parts.push('');
      }
    }

    // 2. Skill-specific evolution
    if (context.skill && context.skill !== 'none') {
      const skillEvolution = this._getEvolution('skill', context.skill);
      if (skillEvolution) {
        parts.push(`## 🧬 Evolved Guidance for ${context.skill}`);
        parts.push(skillEvolution.augmentation);
        parts.push('');
      }

      // Check if this skill is underperforming
      const stats = this.tracker.getSkillStats(context.skill, 30);
      if (stats.total >= 5 && stats.rate < 0.6) {
        parts.push(`## 🔧 Skill Improvement Note`);
        parts.push(`The "${context.skill}" skill has a ${Math.round(stats.rate * 100)}% success rate over the last ${stats.total} tasks.`);
        parts.push('Consider a more careful approach: verify before acting, double-check file paths, and confirm changes.');
        parts.push('');
      }
    }

    // 3. Specialization-specific evolution
    if (context.specialization) {
      const specEvolution = this._getEvolution('spec', context.specialization);
      if (specEvolution) {
        parts.push(`## 🧬 Evolved Guidance for ${context.specialization} role`);
        parts.push(specEvolution.augmentation);
        parts.push('');
      }
    }

    // 4. Task-type recommendations
    if (context.taskType) {
      const bestSpec = this.tracker.getBestSpecialization(context.taskType);
      if (bestSpec && bestSpec !== context.specialization) {
        parts.push(`## 💡 Recommendation`);
        parts.push(`For "${context.taskType}" tasks, the "${bestSpec}" specialization has the best historical success rate.`);
        parts.push('');
      }
    }

    return parts.join('\n');
  }

  /**
   * Record a learning from a completed task and potentially evolve prompts
   * @param {object} context
   * @param {string} context.skill
   * @param {string} context.specialization
   * @param {string} context.taskType
   * @param {boolean} context.success
   * @param {string} [context.failureReason]
   * @param {string} [context.lesson] - What was learned
   */
  async learn(context) {
    const lesson = cleanLesson(context.lesson);
    // Only evolve on failures or explicit lessons
    if (context.success && !lesson) return;

    const key = context.skill && context.skill !== 'none'
      ? `skill:${context.skill}`
      : `spec:${context.specialization || 'general'}`;

    let evolution = this.evolutions.get(key);
    if (!evolution) {
      evolution = {
        key,
        type: context.skill && context.skill !== 'none' ? 'skill' : 'spec',
        name: context.skill || context.specialization || 'general',
        augmentation: '',
        learnings: [],
        version: 0,
        lastUpdated: new Date().toISOString(),
      };
    }

    // Add the new learning. A failure is reduced to a fixed category + canned
    // lesson; the raw failureReason is never stored or put in a prompt.
    const failure = lesson ? null : categorizeFailure(context.failureReason);
    const learning = {
      text: lesson || failure.lesson,
      category: failure ? failure.category : 'lesson',
      timestamp: new Date().toISOString(),
      taskType: context.taskType,
    };

    evolution.learnings.push(learning);

    // Keep last 20 learnings
    if (evolution.learnings.length > 20) {
      evolution.learnings = evolution.learnings.slice(-20);
    }

    // Regenerate augmentation from learnings
    evolution.augmentation = this._buildAugmentation(evolution.learnings);
    evolution.version++;
    evolution.lastUpdated = new Date().toISOString();

    this.evolutions.set(key, evolution);

    // Persist
    await this._save();
  }

  /**
   * Get all evolutions as a summary
   */
  getSummary() {
    const entries = [];
    for (const [key, e] of this.evolutions) {
      entries.push({
        key,
        type: e.type,
        name: e.name,
        version: e.version,
        learningsCount: e.learnings.length,
        lastUpdated: e.lastUpdated,
      });
    }
    return entries;
  }

  // ── Private ──────────────────────────────────────────────────

  _getEvolution(type, name) {
    return this.evolutions.get(`${type}:${name}`);
  }

  _buildAugmentation(learnings) {
    // Category lessons repeat, so list each distinct lesson once (most recent 10)
    const recent = [];
    for (let i = learnings.length - 1; i >= 0 && recent.length < 10; i--) {
      const text = learnings[i]?.text;
      if (text && !recent.includes(text)) recent.unshift(text);
    }
    if (recent.length === 0) return '';

    return ['Lessons from past tasks:', ...recent.map(text => `- ${text}`)].join('\n');
  }

  async _save() {
    try {
      await fs.ensureDir(this.evolutionsDir);
      const data = [...this.evolutions.values()];
      await fs.writeJson(this.evolutionsFile, data, { spaces: 2 });
    } catch (error) {
      console.warn(`[PromptEvolution] Failed to save: ${error.message}`);
    }
  }
}

/**
 * @typedef {object} Evolution
 * @property {string} key
 * @property {string} type - 'skill' or 'spec'
 * @property {string} name
 * @property {string} augmentation
 * @property {Array<{text: string, category: string, timestamp: string, taskType: string}>} learnings
 *   category is a FAILURE_LESSONS id, 'unknown', or 'lesson' (explicit lesson text)
 * @property {number} version
 * @property {string} lastUpdated
 */

export default PromptEvolutionEngine;
