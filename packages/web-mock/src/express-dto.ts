// R10W-B2 — the request checks the API's Nest ValidationPipe applies to the express routes, BEFORE any handler logic
// (`app.setup.ts`: whitelist + forbidNonWhitelisted + transform), copied from the DTO classes rather than guessed:
// packages/api/src/org/mt-onboarding/express-connect.controller.ts (StartDto, DiscoverDto, ChooseScopeDto, GrantDto,
// AbandonDto) and express-handoff.controller.ts (DiscoverDto, ScopeDto, GrantDto).
//
// class-validator semantics reproduced here:
//  · `@IsOptional()` skips ONLY null and undefined — an empty string is checked like any other value;
//  · every failing constraint contributes its message, in the order the decorators were REGISTERED (decorators apply
//    bottom-up / right-to-left, so the one nearest the property comes first);
//  · an unknown property is "property X should not exist" (forbidNonWhitelisted), reported before the field checks;
//  · the answer is Nest's 400 `{ statusCode: 400, message: [...], error: 'Bad Request' }`.
import type { MockResult } from './handlers';

type Rule =
  | { kind: 'isString' }
  | { kind: 'matches'; re: RegExp; message?: string }
  | { kind: 'minLength'; n: number }
  | { kind: 'maxLength'; n: number }
  | { kind: 'isIn'; values: readonly string[] };
export interface DtoField { name: string; optional?: boolean; rules: readonly Rule[] }

/**
 * R11W-2 — a string's length as class-validator's MinLength/MaxLength measure it: they call validator.js `isLength`
 * (node_modules/validator/lib/isLength.js, 13.15.35), which subtracts one for every surrogate pair (an emoji is ONE
 * character, not two UTF-16 units) and one for every presentation sequence (a character followed by the variation
 * selector U+FE0E/U+FE0F). The same two expressions, so the mock refuses exactly what the API refuses.
 */
export function validatorLength(text: string): number {
  const presentationSequences = text.match(/[^\uFE0F\uFE0E][\uFE0F\uFE0E]/g) ?? [];
  const surrogatePairs = text.match(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g) ?? [];
  return text.length - presentationSequences.length - surrogatePairs.length;
}

function failure(rule: Rule, name: string, value: unknown): string | null {
  const text = typeof value === 'string' ? value : null;
  switch (rule.kind) {
    case 'isString': return text === null ? `${name} must be a string` : null;
    case 'matches': return text !== null && rule.re.test(text) ? null : rule.message ?? `${name} must match ${String(rule.re)} regular expression`;
    // Every length rule counts through validatorLength — never `.length` (R11W-2).
    case 'minLength': return text !== null && validatorLength(text) >= rule.n ? null : `${name} must be longer than or equal to ${rule.n} characters`;
    case 'maxLength': return text !== null && validatorLength(text) <= rule.n ? null : `${name} must be shorter than or equal to ${rule.n} characters`;
    case 'isIn': return rule.values.includes(value as string) ? null : `${name} must be one of the following values: ${rule.values.join(', ')}`;
  }
}

/** The ValidationPipe's answer for this body against this DTO, or null when it passes. */
export function validateDto(body: unknown, fields: readonly DtoField[]): MockResult | null {
  const value = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  const messages: string[] = Object.keys(value).filter((key) => !fields.some((f) => f.name === key)).map((key) => `property ${key} should not exist`);
  for (const field of fields) {
    const v = value[field.name];
    if (field.optional && (v === undefined || v === null)) continue;
    for (const rule of field.rules) { const m = failure(rule, field.name, v); if (m) messages.push(m); }
  }
  return messages.length ? { status: 400, body: { statusCode: 400, message: messages, error: 'Bad Request' } } : null;
}

const TENANT_REF = /^([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+)$/i;

/** The express DTOs, each field's constraints in registration order. */
export const EXPRESS_DTO = {
  start: [
    { name: 'interactiveConnection', optional: true, rules: [{ kind: 'matches', re: /^[0-9a-f]{48}$/ }, { kind: 'isString' }] },
    { name: 'accountId', optional: true, rules: [{ kind: 'maxLength', n: 64 }, { kind: 'minLength', n: 1 }, { kind: 'isString' }] },
    { name: 'name', optional: true, rules: [{ kind: 'maxLength', n: 80 }, { kind: 'minLength', n: 1 }, { kind: 'isString' }] },
    { name: 'tenantId', optional: true, rules: [{ kind: 'matches', re: TENANT_REF, message: 'tenantId must be a GUID or a verified domain name' },
      { kind: 'maxLength', n: 253 }, { kind: 'isString' }] },
  ],
  discover: [{ name: 'subscriptionId', optional: true, rules: [{ kind: 'matches', re: /^[0-9a-f-]{36}$/i }, { kind: 'isString' }] }],
  chooseScope: [{ name: 'scope', rules: [
    { kind: 'matches', re: /^\/subscriptions\/[0-9a-fA-F-]{36}(\/resourceGroups\/[A-Za-z0-9._()-]{1,90})?$/, message: 'scope must be a subscription or resource-group ARM id' },
    { kind: 'maxLength', n: 300 }, { kind: 'isString' }] }],
  guestScope: [{ name: 'scope', rules: [{ kind: 'maxLength', n: 300 }, { kind: 'isString' }] }],
  grant: [{ name: 'previewDigest', rules: [{ kind: 'matches', re: /^[0-9a-f]{64}$/ }, { kind: 'isString' }] }],
  abandon: [{ name: 'reason', rules: [{ kind: 'isIn', values: ['expired', 'user-abandoned'] }] }],
} as const satisfies Record<string, readonly DtoField[]>;
