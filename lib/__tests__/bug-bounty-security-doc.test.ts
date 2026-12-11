/**
 * Issue #1161 asks that a researcher reading the bounty page find clear scope, rules, reward and
 * contact. Opening the bounty and booking a third-party audit both need an owner decision (funding,
 * auditor choice) this repository cannot make, so this test holds the one part that is checkable now:
 * the drafted terms in SECURITY.md and the marketing status row that points a reader to them.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GITHUB_URL, STATUS } from '../../apps/marketing/lib/copy';

const ROOT = join(__dirname, '..', '..');
const SECURITY_MD = readFileSync(join(ROOT, 'SECURITY.md'), 'utf8');

function section(markdown: string, heading: string): string {
  const lines = markdown.split('\n');
  const start = lines.findIndex((l) => l.trim() === heading);
  if (start === -1) throw new Error(`heading not found: ${heading}`);
  const end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

describe('SECURITY.md Bug bounty section', () => {
  const bounty = section(SECURITY_MD, '## Bug bounty');

  it('states it is planned and not yet open, not an active claim', () => {
    expect(bounty).toMatch(/Status: planned, not open/);
  });

  it('names a reward figure', () => {
    expect(bounty).toMatch(/A\$500/);
  });

  it('names a scope', () => {
    expect(bounty).toMatch(/\*\*Scope:\*\*/);
  });

  it('names rules a reporter follows', () => {
    expect(bounty).toMatch(/\*\*Rules:\*\*/);
  });

  it('names a payout process', () => {
    expect(bounty).toMatch(/\*\*Payout process:\*\*/);
  });

  it('names a contact channel, shared with Responsible Disclosure', () => {
    expect(bounty).toMatch(/\*\*Contact:\*\*/);
    expect(bounty).toMatch(/Responsible Disclosure/);
  });

  it('ties opening the bounty, the audit booking and the auditor choice to an owner decision', () => {
    expect(bounty).toMatch(/owner decision/);
    expect(bounty).toMatch(/issue #1161/);
  });
});

describe('marketing status row for the bug bounty', () => {
  const row = STATUS.planned.find((r) => r.item === 'Bug bounty');

  it('exists and links to the drafted SECURITY.md terms', () => {
    expect(row).toBeDefined();
    expect(row?.href).toBe(`${GITHUB_URL}/blob/main/SECURITY.md#bug-bounty`);
  });

  it('names the reward so a reader does not have to follow the link to see it', () => {
    expect(row?.note).toMatch(/A\$500/);
  });
});
