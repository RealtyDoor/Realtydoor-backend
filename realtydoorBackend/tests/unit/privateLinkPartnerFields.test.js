// Security audit run-2 (28 Nov 2026), realtydoorBackend:signedurls:resign-any-bucket-key-echoed-in-response: partner profile fields and
// the admin map link must not accept a private bucket link, which the response middleware would hand back freshly signed.
process.env.AWS_S3_BUCKET = 'dummy-bucket';
process.env.AWS_REGION = 'ap-south-1';
const { updateProfileSchema } = require('../../src/modules/partners/partners.validator');
const { updateLocationSchema } = require('../../src/modules/listings/location.validator');

const host = 'https://dummy-bucket.s3.ap-south-1.amazonaws.com';
const privateLink = `${host}/kyc/11111111-2222-3333-4444-555555555555.pdf`;
const expiredSigned = `${privateLink}?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Expires=900&X-Amz-Signature=deadbeef`;

test.each(['websiteUrl', 'profileImageUrl', 'bio', 'address'])('partner %s refuses a private file link, plain or expired-signed', (field) => {
  expect(updateProfileSchema.safeParse({ [field]: privateLink }).success).toBe(false);
  expect(updateProfileSchema.safeParse({ [field]: expiredSigned }).success).toBe(false);
});

test('ordinary partner values still save (public profile photo, outside website, empty website)', () => {
  expect(updateProfileSchema.safeParse({ profileImageUrl: `${host}/partners/profile-photos/a.jpg` }).success).toBe(true);
  expect(updateProfileSchema.safeParse({ websiteUrl: 'https://agency.example' }).success).toBe(true);
  expect(updateProfileSchema.safeParse({ websiteUrl: '' }).success).toBe(true);
  expect(updateProfileSchema.safeParse({ bio: 'Whitefield specialist since 2015' }).success).toBe(true);
});

test('the admin map link refuses a private file link and still accepts a Maps link or null', () => {
  expect(updateLocationSchema.safeParse({ reason: 'moved the pin', mapLink: privateLink }).success).toBe(false);
  expect(updateLocationSchema.safeParse({ reason: 'moved the pin', mapLink: 'https://maps.app.goo.gl/abc' }).success).toBe(true);
  expect(updateLocationSchema.safeParse({ reason: 'moved the pin', mapLink: null }).success).toBe(true);
});
