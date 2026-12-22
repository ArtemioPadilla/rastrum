// Real names are for people with an account. A visitor sees usernames only,
// and their requests must not ask for users.display_name at all.
import { getCachedUser } from './supabase';

/** What to append to a users column list: `, display_name`, or nothing for a
 *  signed-out viewer. Name the variable `nameCol` and write
 *  `username${nameCol}`: tests that read column lists know that form. */
export async function nameColumn(): Promise<string> {
  const user = await getCachedUser().catch(() => null);
  return user ? ', display_name' : '';
}
