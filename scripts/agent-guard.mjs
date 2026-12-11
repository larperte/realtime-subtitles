// Claude Code PreToolUse hook for Bash. Reads the hook JSON on stdin.
// Denies tools the user has ruled out and makes outward-facing steps ask the user first.
import { fileURLToPath } from 'node:url'

export const rules = [
  { decision: 'deny', pattern: /(^|[\s;&|(/])dsh(\s|$)|\.dsh\//, reason: 'The user does not trust DSH for this project; do the work without it.' },
  { decision: 'ask', pattern: /evenhub(-cli@[\d.]+)?\s+--?\s*\w*\s*(upload|promote)|\bevenhub\s+(upload|promote)\b|release-beta|release:beta/,
    unless: /^\s*(npm run release:beta --|node scripts\/release-beta\.mjs)[^;&|`$()<>]*\s--dry-run\b[^;&|`$()<>]*$/,
    reason: 'Publishing a Beta: the user must approve each release.' },
  { decision: 'ask', pattern: /\b(ssh|scp|rsync)\b[^|;&]*50\.6\.251\.130|backend(\.mjs)?\s+deploy|backend:deploy/,
    reason: 'This touches the production VPS. The user types the password in Terminal; never ask for it in chat.' },
]

export function decide(command = '') {
  return rules.find(rule => rule.pattern.test(command) && !rule.unless?.test(command)) ?? null
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  let input = ''
  for await (const chunk of process.stdin) input += chunk
  const rule = decide(JSON.parse(input || '{}').tool_input?.command)
  if (rule) {
    process.stdout.write(JSON.stringify({ hookSpecificOutput: {
      hookEventName: 'PreToolUse', permissionDecision: rule.decision, permissionDecisionReason: rule.reason,
    } }))
  }
}
