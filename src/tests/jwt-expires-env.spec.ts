import { DEFAULT_JWT_EXPIRES, parseJwtExpires, resolveJwtExpires } from '../config/env';

describe('JWT_EXPIRES validation (#1056)', () => {
  it('accepts valid duration strings and positive seconds', () => {
    expect(parseJwtExpires('15m')).toEqual({ value: '15m', seconds: 900, fromDefault: false });
    expect(parseJwtExpires('1h')).toEqual({ value: '1h', seconds: 3600, fromDefault: false });
    expect(parseJwtExpires('7d')).toEqual({ value: '7d', seconds: 604800, fromDefault: false });
    expect(parseJwtExpires('3600')).toEqual({ value: '3600', seconds: 3600, fromDefault: false });
  });

  it('rejects empty, zero, negative, or malformed values', () => {
    for (const invalid of ['', '   ', '0', '-1h', '0m', 'abc', '10y', '1.5h']) {
      expect(() => parseJwtExpires(invalid)).toThrow(/Invalid JWT_EXPIRES/);
    }
  });

  it('uses default when JWT_EXPIRES is unset and throws when invalid in env', () => {
    expect(resolveJwtExpires({})).toEqual({
      value: DEFAULT_JWT_EXPIRES,
      seconds: 86400,
      fromDefault: true,
    });
    expect(() => resolveJwtExpires({ JWT_EXPIRES: 'invalid' })).toThrow(/Invalid JWT_EXPIRES/);
  });
});
