// Site pictures through CloudFront (11 Dec 2026, PROD_PHOTOS_FIX.md Option B). Off until MEDIA_CDN_HOST is set.
const m = require('../../src/lib/mediaHost');
const { trustedHosts } = require('../../src/lib/trustedUrl');

const base = { AWS_S3_BUCKET: 'bkt', AWS_REGION: 'ap-south-2' };
const cdn = { ...base, MEDIA_CDN_HOST: 'https://media.realtydoor.com/' };

test('without a CloudFront host every link is the bucket, as before', () => {
  expect(m.urlForKey('properties/a.jpg', base)).toBe('https://bkt.s3.ap-south-2.amazonaws.com/properties/a.jpg');
});
test('with one, only public pictures get it; papers, KYC and recordings keep the bucket address', () => {
  expect(m.urlForKey('properties/a.jpg', cdn)).toBe('https://media.realtydoor.com/properties/a.jpg');
  expect(m.urlForKey('blog/x.webp', cdn)).toBe('https://media.realtydoor.com/blog/x.webp');
  expect(m.urlForKey('properties/documents/d.pdf', cdn)).toBe('https://bkt.s3.ap-south-2.amazonaws.com/properties/documents/d.pdf');
  expect(m.urlForKey('kyc/k.pdf', cdn)).toBe('https://bkt.s3.ap-south-2.amazonaws.com/kyc/k.pdf');
});
test('both hosts are our own; anything else is not', () => {
  expect(m.keyOfOwnUrl('https://media.realtydoor.com/partners/profile-photos/p.jpg', cdn)).toBe('partners/profile-photos/p.jpg');
  expect(m.keyOfOwnUrl('https://bkt.s3.ap-south-2.amazonaws.com/kyc/k.pdf', cdn)).toBe('kyc/k.pdf');
  expect(m.keyOfOwnUrl('https://evil.example.com/properties/a.jpg', cdn)).toBeNull();
  expect(m.keyOfOwnUrl('https://media.realtydoor.com/properties%2F..%2Fkyc%2Fk.pdf', cdn)).toBeNull();
  expect(trustedHosts(cdn).has('media.realtydoor.com')).toBe(true);
  expect(trustedHosts(base).has('media.realtydoor.com')).toBe(false);
});
test('a bad host value is ignored', () => {
  expect(m.cdnHost({ MEDIA_CDN_HOST: 'evil.com/x?y' })).toBe('');
});
