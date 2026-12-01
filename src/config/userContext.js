import { AsyncLocalStorage } from 'node:async_hooks';

const userContextStorage = new AsyncLocalStorage();

export function runWithUserContext(userId, fn) {
  const cleanId = Math.max(1, Math.round(Number(userId) || 1));
  return userContextStorage.run({ userId: cleanId }, fn);
}

export function getCurrentUserId() {
  const store = userContextStorage.getStore();
  return store?.userId || 1;
}
