/**
 * Write-time secret scrubber. REJECTS — never redacts — on high-confidence patterns,
 * and never echoes the matched value. Applied to every field an agent can write.
 */
const PATTERNS: Array<[string, RegExp]> = [
  ["private key (PEM)", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
  ["AWS access key id", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{22,})\b/],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["Stripe live key", /\b(?:sk|rk)_live_[A-Za-z0-9]{16,}/],
  ["OpenAI/Anthropic-style key", /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/],
  ["Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["Doppler token", /\bdp\.(?:st|ct|sa|scim|audit|pt)\.[A-Za-z0-9_.-]{20,}/],
  ["memory-hub token", /\bmh_(?:live_)?[A-Za-z0-9_-]{30,}/],
  ["JWT", /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/],
  ["Cloudflare API token", /\b(?:cloudflare|cf)[_-]?(?:api[_-]?)?token\b\s*[:=]\s*['"]?[A-Za-z0-9_-]{20,}/i],
  ["Authorization header", /\bauthorization\s*:\s*(?:bearer|basic)\s+[A-Za-z0-9._~+\/=-]{16,}/i],
  ["key=value secret", /\b(?:password|passwd|pwd|secret|client[_-]?secret|api[_-]?key|access[_-]?key|auth[_-]?token|token)\s*[:=]\s*['"]?[^\s'",;]{8,}/i],
];

export function findSecret(...fields: Array<string | undefined | null>): string | null {
  for (const f of fields) {
    if (!f) continue;
    for (const [name, re] of PATTERNS) if (re.test(f)) return name;
  }
  return null;
}
export const SECRET_PATTERN_NAMES = PATTERNS.map(([n]) => n);
