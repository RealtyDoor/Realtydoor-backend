// Units break test (8 Dec 2026): what the live break test found, kept from coming back.
jest.mock('../../src/lib/prisma', () => {
  const models = {};
  return new Proxy({}, {
    get(_t, model) {
      if (typeof model !== 'string' || model === '__esModule' || model === 'then') return undefined;
      models[model] = models[model] || new Proxy({}, { get(m, fn) { if (typeof fn !== 'string') return undefined; m[fn] = m[fn] || jest.fn(); return m[fn]; } });
      return models[model];
    },
  });
});
jest.mock('../../src/lib/notifications', () => ({ notifyAdmins: jest.fn(), createNotification: jest.fn() }));
jest.mock('../../src/lib/auditLog', () => ({ createAuditLog: jest.fn().mockResolvedValue({}) }));
jest.mock('../../src/lib/cache', () => ({ withCache: jest.fn((k, t, fn) => fn()), cacheDel: jest.fn(), cacheDelPattern: jest.fn() }));

const prisma = require('../../src/lib/prisma');
const { unitSchema } = require('../../src/modules/projects/project.validator');
const units = require('../../src/modules/projects/projectUnit.service');
const inv = require('../../src/modules/projects/inventory.service');
const { literal } = require('../../src/lib/searchText');

beforeEach(() => {
  jest.clearAllMocks();
  prisma.project.findUnique.mockResolvedValue({ builderId: 'b1' });
  prisma.projectUnit.count.mockResolvedValue(0);
  prisma.property.updateMany.mockResolvedValue({ count: 0 });
});

describe('unit numbers and limits', () => {
  test('a unit number is trimmed, and only spaces is refused', () => {
    expect(unitSchema.parse({ unitNumber: ' A-101 ' }).unitNumber).toBe('A-101');
    expect(unitSchema.safeParse({ unitNumber: '   ' }).success).toBe(false);
  });
  test('absurd prices, areas and floors are refused; basements and real values pass', () => {
    expect(unitSchema.safeParse({ unitNumber: 'A', price: 1e15 }).success).toBe(false);
    expect(unitSchema.safeParse({ unitNumber: 'A', carpetArea: 1e9 }).success).toBe(false);
    expect(unitSchema.safeParse({ unitNumber: 'A', floorNumber: 100000 }).success).toBe(false);
    expect(unitSchema.safeParse({ unitNumber: 'A', floorNumber: -11 }).success).toBe(false);
    expect(unitSchema.safeParse({ unitNumber: 'A', floorNumber: -2, price: 25e7, carpetArea: 4500 }).success).toBe(true);
  });
  test('adding "a-101" next to "A-101" is refused', async () => {
    prisma.projectUnit.findMany.mockResolvedValue([{ id: 'u1', unitNumber: 'A-101' }]);
    await expect(units.addUnit('p1', 'b1', { unitNumber: 'a-101' })).rejects.toMatchObject({ statusCode: 409 });
    expect(prisma.projectUnit.create).not.toHaveBeenCalled();
  });
  test('renaming to a number another unit has is a 409, not a 500; renaming a unit to its own number in another case is fine', async () => {
    prisma.projectUnit.findFirst.mockResolvedValue({ id: 'u2', unitNumber: 'BT-1', status: 'AVAILABLE', price: 1 });
    prisma.projectUnit.findMany.mockResolvedValue([{ id: 'u1', unitNumber: 'QA-102' }, { id: 'u2', unitNumber: 'BT-1' }]);
    await expect(units.updateUnit('p1', 'u2', 'b1', { unitNumber: 'qa-102' })).rejects.toMatchObject({ statusCode: 409 });
    prisma.projectUnit.update.mockResolvedValue({ id: 'u2', unitNumber: 'bt-1' });
    await expect(units.updateUnit('p1', 'u2', 'b1', { unitNumber: 'bt-1' })).resolves.toMatchObject({ unitNumber: 'bt-1' });
    // Two renames at once: the database index refuses the second.
    prisma.projectUnit.update.mockRejectedValue(Object.assign(new Error('dup'), { code: 'P2002' }));
    await expect(units.updateUnit('p1', 'u2', 'b1', { unitNumber: 'BT-9' })).rejects.toMatchObject({ statusCode: 409 });
  });
});

describe('admin inventory filters', () => {
  test('unknown type or project status is left out instead of reaching the database', () => {
    const w = inv.unitWhere({ unitType: 'XYZ', projectStatus: 'XYZ' });
    expect(w.unitType).toBeUndefined();
    expect(w.project).toBeUndefined();
    expect(inv.unitWhere({ unitType: 'PLOT', projectStatus: 'ARCHIVED' })).toMatchObject({ unitType: 'PLOT', project: { is: { publishStatus: 'ARCHIVED' } } });
  });
  test('the unit search is plain text: "." does not match everything and "(" does not break the query', () => {
    expect(inv.unitWhere({ q: '.*(' }).unitNumber.contains).toBe('\\.\\*\\(');
  });
});

describe('literal()', () => {
  test('escapes every pattern character, trims and cuts', () => {
    expect(literal('a.b*c+d?e^f$g{h}i(j)k|l[m]n\\o/p-q')).toBe('a\\.b\\*c\\+d\\?e\\^f\\$g\\{h\\}i\\(j\\)k\\|l\\[m\\]n\\\\o\\/p\\-q');
    expect(literal('  Whitefield  ')).toBe('Whitefield');
    expect(literal('x'.repeat(300)).length).toBe(100);
    expect(literal(null)).toBe('');
  });
  test('the public property search and locality filter go through it', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '../../src/modules/properties/properties.service.js'), 'utf8');
    expect(src).toMatch(/const q = literal\(query\.q\)/);
    expect(src).toMatch(/contains: literal\(query\.locality\)/);
  });
});
