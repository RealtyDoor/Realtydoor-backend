// Security audit run-2 (28 Nov 2026), finding otpAuth.createAndSendOtp:signup-payload-overwrite-on-resend: the account a signup code
// creates must use the details the person on the signup screen typed. The verify step checks the email it is sent.
const mockCreateUser = jest.fn();
jest.mock('@clerk/clerk-sdk-node', () => ({ createClerkClient: () => ({ users: { createUser: mockCreateUser, getUserList: jest.fn().mockResolvedValue([]) } }) }));
jest.mock('../../src/lib/prisma', () => ({ user: { findFirst: jest.fn(), create: jest.fn(), update: jest.fn() } }));
jest.mock('../../src/lib/otpAuth', () => ({ verifyOtp: jest.fn(), createAndSendOtp: jest.fn() }));
jest.mock('../../src/lib/clerkAdmin', () => ({ setUserRole: jest.fn(), syncUserFields: jest.fn() }));
jest.mock('../../src/lib/wati', () => ({ sendWelcomeWhatsApp: jest.fn().mockResolvedValue() }));
jest.mock('../../src/lib/email', () => ({ sendWelcomeEmail: jest.fn().mockResolvedValue() }));

const otpAuth = require('../../src/lib/otpAuth');
const auth = require('../../src/modules/auth/auth.service');
const { signupVerifySchema } = require('../../src/modules/auth/auth.validator');

const PAYLOAD = { name: 'Other', email: 'other-caller@example.test', role: 'PARTNER' };

beforeEach(() => {
  jest.clearAllMocks();
  otpAuth.verifyOtp.mockResolvedValue({ payload: PAYLOAD });
});

test('a code whose stored details carry a different email than the one on this screen creates no account', async () => {
  await expect(auth.signupVerify({ phone: '+919000000001', code: '123456', email: 'owner@example.test' }))
    .rejects.toMatchObject({ statusCode: 409, data: { code: 'SIGNUP_DETAILS_CHANGED' } });
  expect(mockCreateUser).not.toHaveBeenCalled();
});

test('the verify body accepts the email, and it is optional for older app screens', () => {
  expect(signupVerifySchema.parse({ phone: '+919000000001', code: '123456', email: 'Owner@Example.test' }).email).toBe('owner@example.test');
  expect(signupVerifySchema.parse({ phone: '+919000000001', code: '123456' }).email).toBeUndefined();
});
