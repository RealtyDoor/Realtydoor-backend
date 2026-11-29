// Security audit run-2 (28 Nov 2026), finding users/account-deletion-retains-document-vault: a completed account deletion left the
// buyer's identity and bank documents (rows and private files) in place, and KYC staff could keep opening them.
process.env.AWS_S3_BUCKET = 'dummy-bucket';
process.env.AWS_REGION = 'ap-south-1';
jest.mock('@clerk/clerk-sdk-node', () => ({ createClerkClient: () => ({ users: {}, sessions: {} }) }));
jest.mock('../../src/lib/prisma', () => ({
  userDocument: { findMany: jest.fn(), delete: jest.fn(), findFirst: jest.fn(), count: jest.fn() },
  loanApplication: { findMany: jest.fn(), findFirst: jest.fn() },
  user: { findMany: jest.fn() },
}));
jest.mock('../../src/lib/fileUpload', () => ({ deleteFile: jest.fn() }));

const prisma = require('../../src/lib/prisma');
const { deleteFile } = require('../../src/lib/fileUpload');
const { eraseDocumentVault, bucketKeyOf, vaultKeyOf } = require('../../src/lib/accountDeletion');

const url = (key) => `https://dummy-bucket.s3.ap-south-1.amazonaws.com/${key}`;

beforeEach(() => {
  jest.clearAllMocks();
  prisma.userDocument.delete.mockResolvedValue({});
  deleteFile.mockResolvedValue();
  prisma.loanApplication.findMany.mockResolvedValue([]);
});

describe('eraseDocumentVault', () => {
  test('deletes every document file and row that no loan record needs', async () => {
    prisma.userDocument.findMany.mockResolvedValue([
      { id: 'd1', fileUrl: url('documents/aaa.pdf') },
      { id: 'd2', fileUrl: url('documents/bbb.jpg') },
    ]);
    await expect(eraseDocumentVault('u1')).resolves.toEqual({ removed: 2, kept: 0 });
    expect(deleteFile.mock.calls.map((c) => c[0])).toEqual(['documents/aaa.pdf', 'documents/bbb.jpg']);
    expect(prisma.userDocument.delete).toHaveBeenCalledTimes(2);
  });

  test('a document a loan application points to is kept with that loan record', async () => {
    prisma.userDocument.findMany.mockResolvedValue([{ id: 'd1', fileUrl: url('documents/a.pdf') }, { id: 'd2', fileUrl: url('documents/b.pdf') }, { id: 'd3', fileUrl: url('documents/c.pdf') }]);
    prisma.loanApplication.findMany.mockResolvedValue([{ submittedDocIds: ['d1'], documentSnapshot: [{ documentId: 'd2' }] }]);
    await expect(eraseDocumentVault('u1')).resolves.toEqual({ removed: 1, kept: 2 });
    expect(deleteFile).toHaveBeenCalledWith('documents/c.pdf');
    expect(deleteFile).not.toHaveBeenCalledWith('documents/a.pdf');
  });

  test('a file that cannot be deleted keeps its row and makes the job retry (it throws), so deletion is never marked done with files left', async () => {
    prisma.userDocument.findMany.mockResolvedValue([{ id: 'd1', fileUrl: url('documents/a.pdf') }]);
    deleteFile.mockRejectedValue(new Error('S3 down'));
    await expect(eraseDocumentVault('u1')).rejects.toThrow(/retry/);
    expect(prisma.userDocument.delete).not.toHaveBeenCalled();
  });

  test('a link that is not a documents/ file on our bucket (other host, older bucket) keeps its row and fails the run, never "erased"', async () => {
    prisma.userDocument.findMany.mockResolvedValue([
      { id: 'd1', fileUrl: 'https://evil.example/x.pdf' },
      { id: 'd2', fileUrl: 'https://old-bucket.s3.ap-south-1.amazonaws.com/documents/a.pdf' },
      { id: 'd3', fileUrl: url('documents/ok.pdf') },
    ]);
    await expect(eraseDocumentVault('u1')).rejects.toThrow(/retry/);
    expect(deleteFile).toHaveBeenCalledTimes(1);
    expect(deleteFile).toHaveBeenCalledWith('documents/ok.pdf');
    expect(prisma.userDocument.delete).toHaveBeenCalledTimes(1);
    expect(prisma.userDocument.delete).toHaveBeenCalledWith({ where: { id: 'd3' } });
  });

  test('a row with no file link at all is simply removed', async () => {
    prisma.userDocument.findMany.mockResolvedValue([{ id: 'd1', fileUrl: '' }]);
    await expect(eraseDocumentVault('u1')).resolves.toEqual({ removed: 1, kept: 0 });
  });

  test('bucketKeyOf accepts only our bucket and refuses path tricks', () => {
    expect(bucketKeyOf(url('documents/a%20b.pdf'))).toBe('documents/a b.pdf');
    expect(bucketKeyOf(url('documents/../kyc/x.pdf'))).toBe('kyc/x.pdf'); // URL parsing already resolves ".."
    // A stored link that resolves outside documents/ is never deleted by the vault erasure.
    expect(vaultKeyOf(url('documents/%2E%2E/kyc/x.pdf'))).toBeNull();
    expect(vaultKeyOf(url('documents/a.pdf'))).toBe('documents/a.pdf');
    expect(bucketKeyOf('http://dummy-bucket.s3.ap-south-1.amazonaws.com/documents/a.pdf')).toBeNull();
    expect(bucketKeyOf('https://other-bucket.s3.ap-south-1.amazonaws.com/documents/a.pdf')).toBeNull();
  });
});

describe('admin document list (GET /admin/documents)', () => {
  test("a deleted account's documents come back without a file link", async () => {
    const admin = require('../../src/modules/admin/admin.service');
    prisma.userDocument.findMany.mockResolvedValue([
      { id: 'd1', userId: 'gone', documentType: 'AADHAR', fileUrl: url('documents/a.pdf') },
      { id: 'd2', userId: 'live', documentType: 'PAN_CARD', fileUrl: url('documents/b.pdf') },
    ]);
    prisma.userDocument.count.mockResolvedValue(2);
    prisma.user.findMany.mockResolvedValue([
      { id: 'gone', name: 'Deleted User', email: null, phone: null, deletedAt: new Date() },
      { id: 'live', name: 'Asha', email: 'a@x.test', phone: '+919000000001', deletedAt: null },
    ]);
    const { data } = await admin.adminListDocuments({}, 0, 20);
    expect(data[0]).toMatchObject({ id: 'd1', fileUrl: null, ownerDeleted: true });
    expect(data[1]).toMatchObject({ id: 'd2', fileUrl: url('documents/b.pdf') });
    expect(data[1].user).toEqual({ name: 'Asha', email: 'a@x.test', phone: '+919000000001' });
  });
});
