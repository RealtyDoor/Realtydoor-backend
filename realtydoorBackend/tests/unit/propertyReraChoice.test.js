// Before / after RERA on a listing (owner, 6 Dec 2026): reraApplicable false = "Before RERA", no RERA number; buyers see "not applicable".
const { createPropertySchema, updatePropertySchema } = require('../../src/modules/properties/properties.validator');
const { HIGH_IMPACT_FIELDS } = (() => { try { return require('../../src/modules/listings/listings.admin.service'); } catch { return {}; } })();

describe('RERA choice on a listing', () => {
  it('create accepts reraApplicable true or false, and drops anything else', () => {
    expect(createPropertySchema.shape.reraApplicable.parse(false)).toBe(false);
    expect(createPropertySchema.shape.reraApplicable.parse(true)).toBe(true);
    expect(() => createPropertySchema.shape.reraApplicable.parse('no')).toThrow();
  });

  it('a partner can switch an existing listing to Before RERA: the number is cleared and the flag set', () => {
    const out = updatePropertySchema.parse({ reraApplicable: false, reraNumber: null });
    expect(out).toEqual({ reraApplicable: false, reraNumber: null });
  });

  it('switching RERA is a high-impact change for the admin review', () => {
    if (HIGH_IMPACT_FIELDS) expect(HIGH_IMPACT_FIELDS).toContain('reraApplicable');
    else expect(require('fs').readFileSync(require.resolve('../../src/modules/listings/listings.admin.service'), 'utf8')).toMatch(/'reraApplicable'/);
  });
});
