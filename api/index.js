import {
  extractShortCodeFromRequest,
  handleNodeRedirect,
  isValidShortCode,
} from './_redirect-core.js';

export default async (req, res) => {
  if (req.method === 'GET' || req.method === 'HEAD') {
    const shortCode = extractShortCodeFromRequest(req);
    if (isValidShortCode(shortCode)) {
      return handleNodeRedirect(req, res);
    }
  }

  const { reqHandler } = await import('../dist/precis-ui/server/server.mjs');
  return reqHandler(req, res);
};