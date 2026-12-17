import { expect, it } from 'vitest';
import { parseRobots, robotsAllows } from '../../src/worker/crawl/robots';

it('reads a robots.txt that starts with a UTF-8 byte order mark', () => {
    const body = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('User-agent: *\nDisallow: /private\nCrawl-delay: 3\n')]);
    const policy = parseRobots(body.toString('utf8'));
    expect(robotsAllows('/private/page', policy.rules)).toBe(false);
    expect(robotsAllows('/about', policy.rules)).toBe(true);
    expect(policy.delayMs).toBe(3000);
});

it('accepts CR-only and mixed line endings', () => {
    const crOnly = parseRobots('User-agent: *\rDisallow: /private\rAllow: /private/open\r');
    expect(robotsAllows('/private/page', crOnly.rules)).toBe(false);
    expect(robotsAllows('/private/open', crOnly.rules)).toBe(true);
    const mixed = parseRobots('User-agent: *\r\nDisallow: /a\rDisallow: /b\nDisallow: /c');
    for (const path of ['/a', '/b', '/c']) {
      expect(robotsAllows(path, mixed.rules)).toBe(false);
    }
    expect(robotsAllows('/d', mixed.rules)).toBe(true);
});
