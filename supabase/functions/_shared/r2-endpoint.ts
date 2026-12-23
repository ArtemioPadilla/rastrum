/** R2_ENDPOINT_URL when set (the value get-upload-url uses), else the
 *  account endpoint from R2_ACCOUNT_ID / CF_ACCOUNT_ID. */
export function resolveR2Endpoint(env: (k: string) => string | undefined): string | null {
  const explicit = env('R2_ENDPOINT_URL')?.trim();
  if (explicit) {
    try {
      const u = new URL(explicit);
      if (u.protocol !== 'https:') return null;
      return u.origin;
    } catch {
      return null;
    }
  }
  const account = env('R2_ACCOUNT_ID') ?? env('CF_ACCOUNT_ID');
  return account ? `https://${account}.r2.cloudflarestorage.com` : null;
}
