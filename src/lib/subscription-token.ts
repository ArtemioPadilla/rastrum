/** Claude subscription tokens (sk-ant-oat…) cannot be used for sponsoring
 *  or as a personal key; the server refuses or skips them too. */
export function isSubscriptionToken(secret: string): boolean {
  return secret.trim().startsWith('sk-ant-oat');
}
