import { assertEquals } from 'https://deno.land/std@0.224.0/assert/mod.ts';

Deno.test('sendEmail without RESEND_API_KEY logs the subject, never the address', async () => {
  Deno.env.delete('RESEND_API_KEY');
  const { sendEmail } = await import('./email.ts');
  const logged: string[] = [];
  const warn = console.warn;
  console.warn = (...args: unknown[]) => { logged.push(args.map(String).join(' ')); };
  try {
    const res = await sendEmail({ to: 'someone@example.org', subject: 'Quota at 80%', html: '<p>x</p>' });
    assertEquals(res, { ok: false, skipped: true, error: 'no_api_key' });
  } finally {
    console.warn = warn;
  }
  assertEquals(logged.length, 1);
  assertEquals(logged[0].includes('Quota at 80%'), true);
  assertEquals(logged[0].includes('someone@example.org'), false);
});
