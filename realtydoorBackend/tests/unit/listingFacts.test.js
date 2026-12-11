// Onboarding answers kept on a listing (10 Dec 2026): buyers see only `facts`; legal answers stay in admin-only `adminFacts`.
const { factsFromAnswers, display } = require('../../src/lib/listingFacts');
const { PUBLIC_PROPERTY_FIELDS, PRIVATE_PROPERTY_FIELDS } = require('../../src/modules/properties/properties.service');
const { editPropertySchema } = require('../../src/modules/admin/admin.validator');

describe('listing facts', () => {
  test('splits buyer facts from admin-only legal answers, as display text', () => {
    const out = factsFromAnswers('PLOT', {
      approvingAuthority: 'BMRDA', facings: ['East', 'North'], converted: true, pricePerSqft: 2400,
      titleClear: 'yes', hasDispute: false, surveyNumbers: '12/3', alternatePhone: '9000000000', empty: '',
    }, ['approvingAuthority', 'facings', 'converted', 'pricePerSqft', 'titleClear', 'hasDispute', 'surveyNumbers', 'alternatePhone', 'empty']);
    expect(out.facts).toEqual({ type: 'PLOT', items: [
      { key: 'approvingAuthority', value: 'BMRDA' }, { key: 'facings', value: 'East, North' }, { key: 'converted', value: 'Yes' }, { key: 'pricePerSqft', value: '2400' },
    ] });
    expect(out.adminFacts).toEqual({ type: 'PLOT', items: [{ key: 'titleClear', value: 'Yes' }, { key: 'hasDispute', value: 'No' }, { key: 'surveyNumbers', value: '12/3' }] });
  });
  test('nothing to keep gives nulls; dates show as a day', () => {
    expect(factsFromAnswers('PLOT', {}, [])).toEqual({ facts: null, adminFacts: null });
    expect(display('2027-03-01T00:00:00.000Z')).toBe('2027-03-01');
  });
  test('admin-only facts never reach a public response; buyer facts do', () => {
    expect(PUBLIC_PROPERTY_FIELDS).toContain('facts');
    expect(PUBLIC_PROPERTY_FIELDS).not.toContain('adminFacts');
    expect(PRIVATE_PROPERTY_FIELDS).toContain('adminFacts');
  });
  test('the admin edit accepts both, and clearing them', () => {
    const f = { type: 'PLOT', items: [{ key: 'roadWidth', value: '40 ft' }] };
    expect(editPropertySchema.safeParse({ facts: f, adminFacts: null }).success).toBe(true);
    expect(editPropertySchema.safeParse({ facts: { type: 'PLOT', items: [{ key: '', value: 'x' }] } }).success).toBe(false);
  });
});
