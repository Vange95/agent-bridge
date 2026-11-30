/**
 * Secret redaction inspired by projectmem.
 * Prevents API keys, tokens, JWTs, and private keys from leaking into shared context.
 */
const REDACTION_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  // PEM private keys
  {
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
    replacement: '[REDACTED_PRIVATE_KEY]',
  },
  // OpenAI / Anthropic / Stripe style sk- keys
  {
    pattern: /\b(sk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_\-]{20,})\b/g,
    replacement: '[REDACTED_API_KEY]',
  },
  // Google API keys (AIza...)
  {
    pattern: /\b(AIza[0-9A-Za-z\-_]{30,})\b/g,
    replacement: '[REDACTED_GOOGLE_KEY]',
  },
  // GitHub tokens
  {
    pattern: /\b((?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,})\b/g,
    replacement: '[REDACTED_GITHUB_TOKEN]',
  },
  // AWS Access Key ID
  {
    pattern: /\b(AKIA[0-9A-Z]{16})\b/g,
    replacement: '[REDACTED_AWS_KEY]',
  },
  // Slack tokens
  {
    pattern: /\b(xox[baprs]-[0-9A-Za-z\-]{10,})\b/g,
    replacement: '[REDACTED_SLACK_TOKEN]',
  },
  // Bearer tokens in headers/text
  {
    pattern: /(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi,
    replacement: '$1[REDACTED_BEARER_TOKEN]',
  },
  // JWTs (header.payload.signature)
  {
    pattern: /\beyJ[A-Za-z0-9_\-]{10,}\.eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\b/g,
    replacement: '[REDACTED_JWT]',
  },
];

export function redactSecrets(text: string): string {
  if (!text) return text;
  let result = text;
  for (const { pattern, replacement } of REDACTION_PATTERNS) {
    result = result.replace(pattern, replacement);
  }
  return result;
}
