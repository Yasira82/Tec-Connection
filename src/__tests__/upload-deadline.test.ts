// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// Each upload route PUTs the bytes to object storage under its own deadline
// (TEC-AUDIT-0033). That deadline has to end inside the function's own limit:
// one longer than `maxDuration` never fires, because the platform ends the
// function first (same finding as GPT review, Tec-Explorer #75). The 10 s left
// over covers the presign before the PUT and the save after it.
const ROUTES = [
  'src/app/api/bff/connection/avatar/upload/route.ts',
  'src/app/api/bff/connection/conversations/[id]/avatar/route.ts',
  'src/app/api/bff/connection/conversations/[id]/media/route.ts',
  'src/app/api/bff/connection/stories/upload/route.ts',
];

const num = (src: string, re: RegExp): number => {
  const m = re.exec(src);
  if (!m?.[1]) throw new Error(`not found: ${re}`);
  return Number(m[1].replace(/_/g, ''));
};

describe.each(ROUTES)('upload deadline: %s', (path) => {
  const src = readFileSync(join(process.cwd(), path), 'utf8');

  it('declares its own maxDuration, and the PUT timeout ends 10 s inside it', () => {
    const maxDurationMs = num(src, /export const maxDuration = (\d+)/) * 1000;
    const uploadMs      = num(src, /const UPLOAD_TIMEOUT_MS = ([\d_]+)/);
    expect(uploadMs).toBeGreaterThan(0);
    expect(uploadMs).toBeLessThanOrEqual(maxDurationMs - 10_000);
  });

  it('the PUT uses that timeout', () => {
    expect(src).toMatch(/signal:\s*AbortSignal\.timeout\(UPLOAD_TIMEOUT_MS\)/);
  });
});
