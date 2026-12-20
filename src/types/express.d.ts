export interface Identity {
  /** Stable identifier used for the per-user bucket. */
  id: string;
  kind: 'user' | 'anonymous';
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: Identity;
    }
  }
}
