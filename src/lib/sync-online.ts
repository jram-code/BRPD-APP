// Split out of sync.ts so the Virtual PD outbox can use it without a circular import.
export function isOnline(): boolean {
  return typeof navigator !== 'undefined' ? navigator.onLine : false;
}
