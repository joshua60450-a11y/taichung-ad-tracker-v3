/**
 * Shared error classes for Layer 3 AI auditing and queue drainage.
 * Kept free of external npm dependencies so queue logic runs in zero-dep environments.
 */

export class QuotaExhaustedError extends Error {
  constructor(message, cause = null) {
    super(message);
    this.name = 'QuotaExhaustedError';
    this.code = 429;
    this.cause = cause;
  }
}
