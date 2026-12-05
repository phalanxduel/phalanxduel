import { describe, expect, it, afterEach } from 'vitest';
import { mountReportIssueButton } from '../src/report-issue.js';

describe('mountReportIssueButton', () => {
  afterEach(() => {
    document.getElementById('pz-report-issue')?.remove();
  });

  it('mounts a report issue anchor with pre-filled GitHub issue URL and updates on mousedown', () => {
    mountReportIssueButton();
    const link = document.getElementById('pz-report-issue') as HTMLAnchorElement | null;
    expect(link).not.toBeNull();
    expect(link?.tagName).toBe('A');
    expect(link?.href).toContain('https://github.com/phalanxduel/phalanxduel/issues/new');
    expect(link?.href).toContain('template=bug_report.yml');

    // Idempotent when called again
    mountReportIssueButton();
    expect(document.querySelectorAll('#pz-report-issue')).toHaveLength(1);

    // Refreshes href on mousedown
    link?.dispatchEvent(new MouseEvent('mousedown'));
    expect(link?.href).toContain('version=');
  });
});
