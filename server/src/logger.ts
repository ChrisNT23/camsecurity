const REDACT_PATTERNS: RegExp[] = [
  /postgres(?:ql)?:\/\/[^\s"'`]+/gi,
  /Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
  /(__Host-j5cam_sid|j5cam_sid)=[^;\s]+/gi,
  /"(password|currentPassword|newPassword|credential|token|code|pairingCode)"\s*:\s*"[^"]*"/gi
];

export function redactSensitive(text: string): string {
  let sanitized = text;
  for (const pattern of REDACT_PATTERNS) {
    sanitized = sanitized.replace(pattern, '[REDACTED]');
  }
  return sanitized;
}

function formatError(err: unknown): string {
  if (err instanceof Error) {
    return redactSensitive(`${err.name}: ${err.message}`);
  }
  return redactSensitive(String(err));
}

export const logger = {
  info(message: string, meta?: Record<string, unknown>): void {
    const suffix = meta ? ` ${redactSensitive(JSON.stringify(meta))}` : '';
    console.log(`[J5Cam INFO] ${redactSensitive(message)}${suffix}`);
  },
  warn(message: string, meta?: Record<string, unknown>): void {
    const suffix = meta ? ` ${redactSensitive(JSON.stringify(meta))}` : '';
    console.warn(`[J5Cam WARN] ${redactSensitive(message)}${suffix}`);
  },
  error(message: string, err?: unknown): void {
    const suffix = err !== undefined ? ` | ${formatError(err)}` : '';
    console.error(`[J5Cam ERROR] ${redactSensitive(message)}${suffix}`);
  }
};
