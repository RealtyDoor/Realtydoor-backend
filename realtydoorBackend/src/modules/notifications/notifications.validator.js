const { z } = require('zod');
const { roleEnum } = require('../../utils/validators');
const { isPrivateFileLink, PRIVATE_LINK_MESSAGE } = require('../../lib/signedUrls');

// Security audit run-2 (28 Nov 2026), realtydoorBackend:signedurls:resign-any-bucket-key-echoed-in-response. A broadcast is shown
// to every user and every answer signs private file links, so a private link sent as the whole text would reach them all signed.
const notPrivate = (schema) => schema.refine((v) => !isPrivateFileLink(v), { message: PRIVATE_LINK_MESSAGE });

const broadcastSchema = z.object({
  roles: z.array(roleEnum).optional(),
  title: notPrivate(z.string().min(1, 'title is required').max(200)),
  message: notPrivate(z.string().min(1, 'message is required').max(1000)),
  type: notPrivate(z.string().min(1).max(50)).default('ANNOUNCEMENT'),
});

module.exports = { broadcastSchema };
