#!/usr/bin/env node
'use strict';
// smart-model-router/hooks/classify.js
//
// Classifies a user prompt and outputs a routing decision via JSON.
// Runs on UserPromptSubmit. Hybrid approach:
//   1. Fast rule-based pass (keywords, length, patterns)
//   2. If ambiguous, falls back to a cheap Haiku subprocess call
//
// Output: { "hookSpecificOutput": { "hookEventName": "UserPromptSubmit", "additionalContext": "[ROUTE:MODEL] ..." } }

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const RANK = { haiku: 1, sonnet: 2, opus: 3 };

function tierOf(modelId) {
  const m = (modelId || '').toLowerCase();
  if (m.includes('haiku')) return 'haiku';
  if (m.includes('opus')) return 'opus';
  if (m.includes('sonnet')) return 'sonnet';
  return null;
}

// Read the model configured in settings files. Used as a turn-1 fallback:
// on the first prompt the payload omits the model and no assistant turn exists
// in the transcript yet, so neither live source resolves. Precedence mirrors
// Claude Code: project local → project → active config dir.
//
// The config dir is derived from transcript_path (which always lives under
// <configDir>/projects/...), then CLAUDE_CONFIG_DIR, then ~/.claude. Deriving
// from the transcript is the robust source: the CLAUDE_CONFIG_DIR env var is
// NOT reliably propagated to the hook subprocess, so a custom config dir
// (e.g. .claude-personal) would otherwise be missed and base default to sonnet.
function detectConfiguredTier(data) {
  const cwd = data.cwd || process.cwd();
  const configDirs = [];

  // Most reliable source: this hook always lives under <configDir>/plugins/cache/...
  // so __dirname yields the active config dir with no dependency on env vars or
  // transcript_path, both of which are unavailable on the first prompt of a session.
  const here = __dirname.replace(/\\/g, '/');
  const pi = here.indexOf('/plugins/');
  if (pi !== -1) configDirs.push(here.slice(0, pi));

  const tp = data.transcript_path;
  if (tp) {
    const idx = tp.replace(/\\/g, '/').indexOf('/projects/');
    if (idx !== -1) configDirs.push(tp.slice(0, idx));
  }
  if (process.env.CLAUDE_CONFIG_DIR) configDirs.push(process.env.CLAUDE_CONFIG_DIR);
  configDirs.push(path.join(os.homedir(), '.claude'));

  const rawCandidates = [
    path.join(cwd, '.claude', 'settings.local.json'),
    path.join(cwd, '.claude', 'settings.json'),
    ...configDirs.map(d => path.join(d, 'settings.json')),
  ];
  // Dedupe: configDirs often resolve to the same dir via different sources
  // (__dirname, transcript, CLAUDE_CONFIG_DIR) and differ only by slash style
  // or case, so normalize before comparing to avoid reading the same file 3×.
  const seen = new Set();
  const candidates = rawCandidates.filter(f => {
    const k = f.replace(/\\/g, '/').toLowerCase();
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  for (const f of candidates) {
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      const t = tierOf(typeof j.model === 'string' ? j.model : null);
      if (t) return t;
    } catch (e) { /* missing / unparsable → next candidate */ }
  }
  return null;
}

// Detect the model the session is CURRENTLY running on — treated as the base.
// Priority: explicit model on the hook payload (reflects live /model switches)
// → last assistant turn in the transcript → configured model in settings
// (turn-1 fallback) → null (caller defaults to sonnet).
function detectBaseTier(data) {
  const direct = tierOf(data.model || data.model_id || (data.model_info && data.model_info.id));
  if (direct) return direct;

  const tp = data.transcript_path;
  if (tp) {
    try {
      const text = fs.readFileSync(tp, 'utf8');
      const lines = text.split('\n');
      for (let i = lines.length - 1; i >= 0 && i >= lines.length - 400; i--) {
        const line = lines[i].trim();
        if (!line || line.indexOf('"model"') === -1) continue;
        let obj;
        try { obj = JSON.parse(line); } catch (e) { continue; }
        if (obj.type !== 'assistant') continue;
        const t = tierOf((obj.message && obj.message.model) || obj.model);
        if (t) return t;
      }
    } catch (e) { /* unreadable / locked → fall through */ }
  }

  return detectConfiguredTier(data);
}

const chunks = [];
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => chunks.push(d));
process.stdin.on('end', () => run(chunks.join('')));

function classify(lower, len) {
  // PASS 1: Opus — investigation / analysis / planning ONLY
  if (/investigat|analyz|analys|diagnos|audit|root cause|post.?mortem|why (is|are|does|do|did|has|have)|how does .{20,}work|trace (through|the)|walk (me )?through (how|why|the)|understand (the|this|how|why)|figure out (why|what|how)|what (is|are) (causing|happening|going on)|review (and|then) (suggest|recommend|propose|plan)|plan (the|a|an|this)\b|planning|design (doc|document|proposal|spec|rfc)|write (a|an) (design doc|spec|rfc|proposal|plan|analysis|report)|strategic|tradeoff|compare (options|approaches|tradeoffs|alternatives)|pros and cons|should (we|i) (use|choose|adopt|migrate|switch)|recommend (an?|the) (approach|solution|architecture|strategy)/.test(lower)) {
    return ['opus', 'keyword:investigation/analysis/planning'];
  }

  // PASS 2: Haiku — pure lookup / search / trivial explain
  if (/^(what is|what are|list|show|find|search|grep|look up|where is|which file|how many|count|ls |cat |pwd|cd |echo |print |display |tell me what|define |meaning of)/.test(lower)) {
    return ['haiku', 'keyword:lookup/search'];
  }

  // Haiku: search/find anywhere (no implementation keywords)
  if (/(search|find|grep|look for|look up|locate|where is|which file|list all|show all)/.test(lower)) {
    if (!/fix |debug|implement|build|create|write|refactor|test|deploy|migrate|add (a|an) |update |analyz|plan|review|investigat|and (fix|update|change|modify|edit|refactor)/.test(lower)) {
      return ['haiku', 'keyword:search/find'];
    }
  }

  // Haiku: very short prompts (≤60 chars), no coding keywords
  if (len <= 60 && !/fix |debug|implement|build|create|write|refactor|test|deploy|migrate|add (a|an) |update |analyz|plan|review|investigat/.test(lower)) {
    return ['haiku', 'short-prompt'];
  }

  // Haiku: short read/explain tasks (≤120 chars)
  if (len <= 120 && /^(explain|summarize|describe|read|open|view|check|verify|confirm|is |are |does |do |can |will )/.test(lower)) {
    return ['haiku', 'keyword:explain/read'];
  }

  // PASS 3: Sonnet — coding / implementation
  if (/fix |debug|implement|build|create|write (a |an )?(function|test|class|component|script|module)|add (a |an )?(function|method|class|test|endpoint|route|feature)|update (the |this )?(function|method|class|component)|refactor|migrate|deploy|edit|modify|change|rename|delete|remove (the|this)|make (this|the) (test|function|method)|resolve (the|this) (error|issue|bug|exception)|across (all|multiple|every)|entire (codebase|project|repo)|end.to.end/.test(lower)) {
    return ['sonnet', 'keyword:coding/implementation'];
  }

  return null; // needs AI fallback
}

function run(raw) {
  let prompt = '';
  let data = {};
  try {
    data = JSON.parse(raw);
    prompt = data.prompt || data.user_prompt || data.message || '';
  } catch (e) {}

  const empty = () => process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: '' }
  }));

  if (!prompt) return empty();

  const lower = prompt.toLowerCase();
  const len = prompt.length;

  let tier, reason;
  const quick = classify(lower, len);

  if (quick) {
    [tier, reason] = quick;
  } else {
    // AI fallback via claude -p (uses subscription session, no API key needed)
    const snippet = prompt.slice(0, 400);
    const classifyPrompt =
      'Classify this task with exactly one word — haiku, sonnet, or opus — and nothing else.\n\n' +
      'haiku  = trivial lookups, file searches, grep/ls/cat, short one-liner explanations\n' +
      'sonnet = ALL implementation tasks: coding, debugging, writing tests, refactoring, migrations (even large ones)\n' +
      'opus   = investigation, analysis, planning, and design work ONLY — understanding why something is broken, auditing, writing specs/RFCs, comparing approaches, strategic decisions\n\n' +
      'Task: ' + snippet;

    try {
      const res = spawnSync('claude', ['-p', classifyPrompt, '--model', 'haiku', '--output-format', 'text'], {
        timeout: 10000,
        encoding: 'utf8',
        windowsHide: true
      });
      if (res.status === 0 && res.stdout) {
        const ai = res.stdout.toLowerCase().replace(/\s/g, '').slice(0, 10);
        if (['haiku', 'sonnet', 'opus'].includes(ai)) {
          tier = ai;
          reason = 'ai-classifier(subscription)';
        } else {
          tier = 'sonnet';
          reason = 'ai-fallback-invalid';
        }
      } else {
        tier = 'sonnet';
        reason = 'default';
      }
    } catch (e) {
      tier = 'sonnet';
      reason = 'default';
    }
  }

  const route = tier === 'haiku' ? 'haiku' : tier === 'opus' ? 'opus' : 'sonnet';
  const base = detectBaseTier(data) || 'sonnet';

  // Decide the action relative to the CURRENT (base) model, not a fixed Sonnet assumption.
  let directive;
  if (route === base) {
    directive = `on base (${base}) — answer directly, do NOT delegate`;
  } else if (RANK[route] < RANK[base]) {
    directive = `cheaper than base (${base}) — OPTIONAL: delegate to Agent(model="${route}") if the task is self-contained, else answer directly`;
  } else {
    directive = `more capable than base (${base}) — delegate this turn to Agent(model="${route}")`;
  }

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: `[ROUTE:${route.toUpperCase()}] [BASE:${base.toUpperCase()}] (classifier: ${reason}) — ${directive}`
    }
  }));
}
