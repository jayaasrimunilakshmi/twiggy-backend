import type { VerifiedAuthContext } from '../middleware/auth.js';

declare module 'express-serve-static-core' {
  interface Request {
    requestId?: string | undefined;
    auth?: VerifiedAuthContext | undefined;
  }
}

export {};
