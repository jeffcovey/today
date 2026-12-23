import {
  configuredToken,
  MIN_TOKEN_LENGTH,
  trmnlTarget,
  trmnlTokenMatches,
  TRMNL_TOKEN_ENV
} from '../src/trmnl-access.js';

const TOKEN = 'a'.repeat(MIN_TOKEN_LENGTH);

describe('configuredToken', () => {
  test('returns a long enough token, trimmed', () => {
    expect(configuredToken({ [TRMNL_TOKEN_ENV]: ` ${TOKEN} ` })).toBe(TOKEN);
  });

  test.each([
    ['missing', undefined],
    ['empty', ''],
    ['too short', 'changeme']
  ])('is empty when the token is %s', (_label, value) => {
    expect(configuredToken({ [TRMNL_TOKEN_ENV]: value })).toBe('');
  });
});

describe('trmnlTokenMatches', () => {
  test('accepts the configured token', () => {
    expect(trmnlTokenMatches(TOKEN, TOKEN)).toBe(true);
  });

  test.each([
    ['a different token', 'b'.repeat(MIN_TOKEN_LENGTH)],
    ['a prefix of it', TOKEN.slice(1)],
    ['an empty string', ''],
    ['no token', undefined],
    ['a multi-byte token of the same length', 'é'.repeat(MIN_TOKEN_LENGTH)]
  ])('refuses %s', (_label, given) => {
    expect(trmnlTokenMatches(given, TOKEN)).toBe(false);
  });

  test('refuses everything when no token is configured', () => {
    expect(trmnlTokenMatches('', '')).toBe(false);
  });
});

describe('trmnlTarget', () => {
  test.each([
    [`/${TOKEN}/now?embed&zoom=150`, '/now?embed&zoom=150'],
    [`/${TOKEN}/graphs/weight.svg`, '/graphs/weight.svg'],
    [`/${TOKEN}/tasks/today?embed`, '/tasks/today?embed'],
    [`/${TOKEN}/`, '/'],
    [`/${TOKEN}`, '/'],
    [`/${TOKEN}/a/../now`, '/now']
  ])('serves %s as %s', (url, target) => {
    expect(trmnlTarget('GET', url, TOKEN)).toBe(target);
  });

  test('allows HEAD', () => {
    expect(trmnlTarget('HEAD', `/${TOKEN}/now`, TOKEN)).toBe('/now');
  });

  test.each(['POST', 'PUT', 'PATCH', 'DELETE'])('refuses %s', (method) => {
    expect(trmnlTarget(method, `/${TOKEN}/now`, TOKEN)).toBeNull();
  });

  test.each([
    ['a wrong token', `/${'b'.repeat(MIN_TOKEN_LENGTH)}/now`],
    ['no token', '/'],
    ['an empty URL', '']
  ])('refuses %s', (_label, url) => {
    expect(trmnlTarget('GET', url, TOKEN)).toBeNull();
  });

  test('refuses everything when no token is configured', () => {
    expect(trmnlTarget('GET', '/x/now', '')).toBeNull();
  });

  test.each([
    `/${TOKEN}/_console`,
    `/${TOKEN}/_console/`,
    `/${TOKEN}/_Console/launch`,
    `/${TOKEN}/%5Fconsole`,
    `/${TOKEN}/now/../_console`,
    `/${TOKEN}/auth/login`,
    `/${TOKEN}/auth/logout`
  ])('never serves the console or login: %s', (url) => {
    expect(trmnlTarget('GET', url, TOKEN)).toBeNull();
  });

  test('a path that only starts like a blocked one is fine', () => {
    expect(trmnlTarget('GET', `/${TOKEN}/authors.md`, TOKEN)).toBe('/authors.md');
  });
});
