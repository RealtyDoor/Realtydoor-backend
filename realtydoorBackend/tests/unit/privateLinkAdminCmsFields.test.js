// Security audit run-2 (28 Nov 2026), realtydoorBackend:signedurls:resign-any-bucket-key-echoed-in-response: admin, CMS, locality,
// contact and broadcast fields must not accept a private bucket link, which the response middleware would hand back freshly signed.
process.env.AWS_S3_BUCKET = 'dummy-bucket';
process.env.AWS_REGION = 'ap-south-1';
const admin = require('../../src/modules/admin/admin.validator');
const { createContentSchema, updateContentSchema } = require('../../src/modules/cms/cms.validator');
const { upsertLocalitySchema } = require('../../src/modules/locality/locality.validator');
const contact = require('../../src/modules/contact/contact.admin.validator');
const { broadcastSchema } = require('../../src/modules/notifications/notifications.validator');

const host = 'https://dummy-bucket.s3.ap-south-1.amazonaws.com';
const kyc = `${host}/kyc/11111111-2222-3333-4444-555555555555.pdf`;
const signed = `${kyc}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=900&X-Amz-Signature=deadbeef`;
const listingDoc = `${host}/properties/documents/a.pdf`; // private although inside the public properties/ folder
const PRIVATE = [kyc, signed, listingDoc];
const PUBLIC = ['properties/a.jpg', 'blog/a.jpg', 'admin-cms/a.jpg', 'partners/profile-photos/a.jpg', 'microsites/a.jpg'].map((k) => `${host}/${k}`);

const refuses = (schema, body) => expect(schema.safeParse(body).success).toBe(false);
const accepts = (schema, body) => {
  const r = schema.safeParse(body);
  if (!r.success) throw new Error(JSON.stringify(r.error.issues));
};

const locality = { city: 'Bengaluru', locality: 'Whitefield', avgPricePerSqftPaise: 100 };

describe.each(PRIVATE)('refuses private link %s', (link) => {
  test.each(['mapLink', 'loanNocUrl', 'floorPlanUrl', 'virtualTourUrl', 'videoUrl', 'adminEditNote', 'description'])('admin listing edit %s', (f) => {
    refuses(admin.editPropertySchema, { [f]: link });
  });
  test('admin listing edit list fields', () => refuses(admin.editPropertySchema, { amenities: [link] }));
  test('admin services, team, loan, lead, ticket, vendor, notes', () => {
    refuses(admin.createServiceSchema, { name: 'Loan', shortDesc: 'Short desc', description: 'A long description', price: 1, category: 'LOAN', features: ['x'], imageUrl: link });
    refuses(admin.updateServiceSchema, { features: [link] });
    refuses(admin.createTeamMemberSchema, { name: 'Asha', title: 'Head', avatarUrl: link });
    refuses(admin.updateTeamMemberSchema, { title: link });
    refuses(admin.updateLoanStatusSchema, { status: 'SANCTIONED', sanctionLetterUrl: link });
    refuses(admin.updateLoanStatusSchema, { status: 'REJECTED', rejectionReason: link });
    refuses(admin.createLeadSchema, { buyerName: 'Asha', buyerPhone: '9876543210', source: 'PHONE', propertyInterest: link, city: 'Bengaluru', consent: true });
    refuses(admin.rejectLeadSchema, { reason: link });
    refuses(admin.requestPropertyChangesSchema, { items: [link] });
    refuses(admin.requestKycDocumentsSchema, { items: ['PAN card'], note: link });
    refuses(admin.resolveTicketSchema, { note: link });
    refuses(admin.createVendorSchema, { name: 'Ravi', phone: '98765', category: 'PLUMBING', notes: link });
    refuses(admin.adminResolveDisputeSchema, { adminNote: link });
    refuses(admin.updateVideoTourSchema, { adminNote: link });
    refuses(admin.suspendUserSchema, { suspend: true, reason: link });
  });
  test('CMS create and update, declared, undeclared (linkUrl) and inside JSON content', () => {
    const base = { slug: 'hello', type: 'BANNER', title: 'Hello' };
    refuses(createContentSchema, { ...base, linkUrl: link });
    refuses(createContentSchema, { ...base, body: link });
    refuses(createContentSchema, { ...base, content: JSON.stringify([{ question: 'Q', answer: link }]) });
    refuses(updateContentSchema, { linkUrl: link });
    refuses(updateContentSchema, { meta: { image: [link] } });
  });
  test('locality report, nested text', () => {
    refuses(upsertLocalitySchema, { ...locality, faqs: [{ question: 'Q', answer: link }] });
    refuses(upsertLocalitySchema, { ...locality, localTruth: [{ note: 'n', source: link }] });
    refuses(upsertLocalitySchema, { ...locality, about: link });
  });
  test('contact reply, template, compose and broadcast', () => {
    refuses(contact.replySchema, { body: link });
    refuses(contact.templateSchema, { name: 'Hi', subject: 's', body: link });
    refuses(contact.updateTemplateSchema, { subject: link });
    refuses(contact.composeSchema, { name: 'Asha', email: 'a@b.in', subject: 'Hello', body: link });
    refuses(broadcastSchema, { title: 'Hi', message: link });
  });
});

describe.each(PUBLIC)('still accepts public link %s', (link) => {
  test('admin, CMS, locality', () => {
    accepts(admin.editPropertySchema, { floorPlanUrl: link, images: [link], videoUrl: link });
    accepts(admin.createTeamMemberSchema, { name: 'Asha', title: 'Head', avatarUrl: link });
    accepts(admin.updateServiceSchema, { imageUrl: link });
    accepts(createContentSchema, { slug: 'hello', type: 'BANNER', title: 'Hello', linkUrl: link, content: JSON.stringify({ img: link }) });
    accepts(updateContentSchema, { linkUrl: link });
    accepts(upsertLocalitySchema, { ...locality, faqs: [{ question: 'Q', answer: link }] });
  });
});

test('ordinary text and outside links still save', () => {
  accepts(admin.editPropertySchema, { title: 'Sunny 3 BHK flat', mapLink: 'https://maps.google.com/?q=1,2', locality: 'whitefield' });
  accepts(createContentSchema, { slug: 'faq', type: 'FAQ', title: 'FAQ', body: 'Plain text body', linkUrl: 'https://example.com' });
  accepts(contact.replySchema, { body: 'Thanks, we will call you.' });
  accepts(broadcastSchema, { title: 'Hello', message: 'New listings this week' });
  accepts(upsertLocalitySchema, { ...locality, about: 'A tech hub in east Bengaluru.' });
});

test('fields that hold real private uploads written by the server are left alone', () => {
  // The admin video tour form sends back the uploaded video-tours/ link on every update; ticket evidence is a private upload.
  accepts(admin.updateVideoTourSchema, { videoUrl: `${host}/video-tours/a.mp4`, adminNote: 'Done' });
  accepts(admin.resolveTicketSchema, { resolutionUrls: [`${host}/tickets/a.jpg`] });
});
