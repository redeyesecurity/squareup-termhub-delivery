#!/usr/bin/env node
/**
 * Analyzes claude-usage.jsonl and produces a rollup by caller.
 *
 * Usage:
 *   node scripts/token-rollup.mjs [--hours 24] [--caller <name>]
 *
 * Examples:
 *   node scripts/token-rollup.mjs                    # last 24 hours, all callers
 *   node scripts/token-rollup.mjs --hours 168        # last week
 *   node scripts/token-rollup.mjs --caller worker-01 # last 24h for worker-01
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HOME = process.env.HOME || process.env.USERPROFILE;
const LOG_FILE = path.join(HOME, '.squareup', 'logs', 'claude-usage.jsonl');

// Parse command line arguments
const args = process.argv.slice(2);
let hours = 24;
let filterCaller = null;

for (let i = 0; i < args.length; i++) {
  if (args[i] === '--hours' && i + 1 < args.length) {
    hours = parseInt(args[i + 1], 10);
    i++;
  } else if (args[i] === '--caller' && i + 1 < args.length) {
    filterCaller = args[i + 1];
    i++;
  }
}

// Check if log file exists
if (!fs.existsSync(LOG_FILE)) {
  console.error(`No log file found at ${LOG_FILE}`);
  console.error('Run some claude-logged commands first to generate logs.');
  process.exit(1);
}

// Read and parse log entries
const now = new Date();
const cutoff = new Date(now.getTime() - hours * 60 * 60 * 1000);

const lines = fs.readFileSync(LOG_FILE, 'utf-8').trim().split('\n');
const entries = [];

for (const line of lines) {
  if (!line.trim()) continue;
  try {
    const entry = JSON.parse(line);
    const timestamp = new Date(entry.timestamp);

    if (timestamp >= cutoff) {
      if (!filterCaller || entry.caller === filterCaller) {
        entries.push(entry);
      }
    }
  } catch (err) {
    console.warn(`Skipping malformed line: ${line}`);
  }
}

if (entries.length === 0) {
  console.log(`No entries found in the last ${hours} hours${filterCaller ? ` for caller ${filterCaller}` : ''}.`);
  process.exit(0);
}

// Aggregate by caller
const byCaller = {};

for (const entry of entries) {
  const caller = entry.caller;

  if (!byCaller[caller]) {
    byCaller[caller] = {
      count: 0,
      total_wall_seconds: 0,
      total_input_tokens: 0,
      total_output_tokens: 0,
      total_tokens: 0,
      models: {},
      tickets: new Set(),
      failures: 0,
    };
  }

  const stats = byCaller[caller];
  stats.count++;
  stats.total_wall_seconds += entry.wall_seconds || 0;
  stats.total_input_tokens += entry.input_tokens || 0;
  stats.total_output_tokens += entry.output_tokens || 0;
  stats.total_tokens += entry.total_tokens || 0;

  const model = entry.model || 'unknown';
  if (!stats.models[model]) {
    stats.models[model] = 0;
  }
  stats.models[model]++;

  if (entry.ticket) {
    stats.tickets.add(entry.ticket);
  }

  if (entry.exit_code !== 0) {
    stats.failures++;
  }
}

// Sort by total tokens (descending)
const sorted = Object.entries(byCaller).sort((a, b) => b[1].total_tokens - a[1].total_tokens);

// Display results
console.log(`\nClaude Token Usage Report (last ${hours} hours)`);
console.log(`Generated: ${now.toISOString()}`);
console.log(`Total entries: ${entries.length}`);
console.log('='.repeat(80));

for (const [caller, stats] of sorted) {
  console.log(`\nCaller: ${caller}`);
  console.log(`  Invocations: ${stats.count}`);
  console.log(`  Total tokens: ${stats.total_tokens.toLocaleString()}`);
  console.log(`  Input tokens: ${stats.total_input_tokens.toLocaleString()}`);
  console.log(`  Output tokens: ${stats.total_output_tokens.toLocaleString()}`);
  console.log(`  Wall time: ${formatDuration(stats.total_wall_seconds)}`);
  console.log(`  Avg tokens/call: ${Math.round(stats.total_tokens / stats.count).toLocaleString()}`);
  console.log(`  Failures: ${stats.failures}`);

  console.log(`  Models:`);
  for (const [model, count] of Object.entries(stats.models).sort((a, b) => b[1] - a[1])) {
    console.log(`    ${model}: ${count} calls`);
  }

  if (stats.tickets.size > 0) {
    console.log(`  Tickets: ${stats.tickets.size} unique (${Array.from(stats.tickets).slice(0, 5).join(', ')}${stats.tickets.size > 5 ? ', ...' : ''})`);
  }
}

// Summary totals
console.log('\n' + '='.repeat(80));
const grandTotal = sorted.reduce((sum, [, stats]) => sum + stats.total_tokens, 0);
const grandCalls = sorted.reduce((sum, [, stats]) => sum + stats.count, 0);
const grandWall = sorted.reduce((sum, [, stats]) => sum + stats.total_wall_seconds, 0);

console.log(`Grand total: ${grandTotal.toLocaleString()} tokens across ${grandCalls} calls`);
console.log(`Total wall time: ${formatDuration(grandWall)}`);
console.log(`Average: ${Math.round(grandTotal / grandCalls).toLocaleString()} tokens/call`);

// Helper function to format duration
function formatDuration(seconds) {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const secs = Math.floor(seconds % 60);

  const parts = [];
  if (hours > 0) parts.push(`${hours}h`);
  if (minutes > 0) parts.push(`${minutes}m`);
  if (secs > 0 || parts.length === 0) parts.push(`${secs}s`);

  return parts.join(' ');
}
