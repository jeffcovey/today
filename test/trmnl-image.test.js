import path from 'path';
import {
  configuredToken,
  MIN_TOKEN_LENGTH,
  renderSettings,
  trmnlImagePath,
  trmnlTokenMatches,
  TRMNL_TOKEN_ENV
} from '../src/trmnl-image.js';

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
    expect(trmnlTokenMatches(TOKEN, '')).toBe(false);
  });
});

describe('renderSettings', () => {
  test('defaults to /now on the 800×480 TRMNL OG at 150%', () => {
    expect(renderSettings({})).toEqual({ page: 'now', width: 800, height: 480, zoom: 150 });
  });

  test('takes overrides, and ignores ones that are not positive numbers', () => {
    expect(renderSettings({
      TRMNL_IMAGE_PAGE: '/plans/today',
      TRMNL_IMAGE_WIDTH: '1872',
      TRMNL_IMAGE_HEIGHT: '1404',
      TRMNL_IMAGE_ZOOM: 'big'
    })).toEqual({ page: 'plans/today', width: 1872, height: 1404, zoom: 150 });
  });
});

test('the image lives in .data/trmnl', () => {
  expect(trmnlImagePath('/app')).toBe(path.join('/app', '.data', 'trmnl', 'now.png'));
});
