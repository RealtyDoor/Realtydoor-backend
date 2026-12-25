const { whyNotCopied, toRecord, toCreateData, planCopy } = require('../../src/lib/localityTransfer');

const report = (over = {}) => ({
  id: '65f000000000000000000001', city: 'Bengaluru', locality: 'Whitefield', avgPricePerSqftPaise: 950000,
  nearbyInfra: [], bestFor: [], dataAsOfDate: new Date('2026-10-27T00:00:00Z'), updatedByAdminId: '65f0000000000000000000aa',
  createdAt: new Date(), updatedAt: new Date(), faqs: [{ question: 'Q', answer: 'A' }], ...over,
});

describe('locality report transfer', () => {
  test('a normal report is copied', () => {
    expect(whyNotCopied(report())).toBeNull();
  });

  test('test-looking names are left out', () => {
    expect(whyNotCopied(report({ locality: 'QA Layout' }))).toBe('test-looking name');
    expect(whyNotCopied(report({ city: 'Test City' }))).toBe('test-looking name');
    expect(whyNotCopied(report({ locality: 'Sampige Road' }))).toBeNull(); // "sample" must not match real names
  });

  test('links into our own file bucket are left out', () => {
    expect(whyNotCopied(report({ about: 'see https://realtydoor-production.s3.ap-south-2.amazonaws.com/x.jpg' }))).toBe('links to our own file bucket');
    expect(whyNotCopied(report({ localTruth: [{ note: 'n', source: 'https://www.squareyards.com/x' }] }))).toBeNull();
  });

  test('ids, timestamps and the dev admin id are dropped; the date survives a file round trip', () => {
    const rec = JSON.parse(JSON.stringify(toRecord(report())));
    expect(rec).not.toHaveProperty('id');
    expect(rec).not.toHaveProperty('updatedByAdminId');
    expect(rec).not.toHaveProperty('createdAt');
    const data = toCreateData(rec);
    expect(data.dataAsOfDate).toEqual(new Date('2026-10-27T00:00:00Z'));
    expect(data.faqs).toEqual([{ question: 'Q', answer: 'A' }]);
  });

  test('a bad date stops the copy', () => {
    expect(() => toCreateData({ city: 'A', locality: 'B', dataAsOfDate: 'nope' })).toThrow(/Bad dataAsOfDate/);
  });

  test('never overwrites a report the target has, ignores case, skips duplicates, honours the city filter', () => {
    const recs = [
      toRecord(report()),
      toRecord(report({ locality: 'Hebbal' })),
      toRecord(report({ locality: 'hebbal ' })),
      toRecord(report({ city: 'Pune', locality: 'Baner' })),
    ];
    const plan = planCopy(recs, { existing: [{ city: 'bengaluru', locality: 'WHITEFIELD' }], cities: ['Bengaluru'] });
    expect(plan.toCreate.map((c) => c.name)).toEqual(['Bengaluru | Hebbal']);
    expect(plan.skipped.map((s) => s.reason)).toEqual(['already in target', 'duplicate in file', 'city not chosen']);
  });
});
